import importlib.util
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1] / 'hermes-adapter/session-query-plugin'
def module(name, file):
    spec = importlib.util.spec_from_file_location(name, ROOT / file)
    value = importlib.util.module_from_spec(spec); spec.loader.exec_module(value); return value
snapshot = module('query_snapshot', 'snapshot.py')
plugin = module('query_plugin', '__init__.py')

class QueryTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.file = Path(self.temp.name) / 'state.db'
        self.db = sqlite3.connect(self.file); self.addCleanup(self.db.close)
        self.db.executescript('''CREATE TABLE sessions(id TEXT PRIMARY KEY, source TEXT,user_id TEXT,chat_type TEXT,origin_json TEXT,parent_session_id TEXT,model_config TEXT,profile_name TEXT,transport_profile TEXT,title TEXT,started_at REAL);
        CREATE TABLE messages(id INTEGER PRIMARY KEY,session_id TEXT,role TEXT,content TEXT,tool_call_id TEXT,tool_calls TEXT,tool_name TEXT,timestamp REAL,active INTEGER,compacted INTEGER);''')
        for sid, user, kind in [('current','one','dm'),('earlier','one','dm'),('other','two','dm'),('group','one','group'),('unknown',None,'dm')]:
            self.db.execute('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?)',(sid,'matrix',user,kind,'{}',None,'{}','profile','profile',sid,1))
            self.db.execute('INSERT INTO messages(session_id,role,content,timestamp,active,compacted) VALUES (?,?,?,?,1,0)',(sid,'user','PRIOR_APPROACH' if sid=='earlier' else 'PRIVATE_'+sid,1))
        self.db.execute('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?)',('child','subagent',None,None,None,'current',json.dumps({'_delegate_from':'current'}),'profile','profile','child',2))
        self.db.commit()
    def request(self, sid='current', **kwargs):
        return {'database':str(self.file),'agent':'test','session':sid,**kwargs}
    def test_scoped_history_and_delegation(self):
        before=self.file.read_bytes(); result=snapshot.build(self.request())
        self.assertEqual({r['session_id'] for r in result['snapshot']['sessions']},{'current','earlier','child'})
        self.assertEqual(self.file.read_bytes(),before)
        child=snapshot.build(self.request('child')); self.assertEqual(child['bindings']['child'],result['bindings']['current'])
        with self.assertRaises(ValueError):snapshot.build(self.request('group'))
        with self.assertRaises(ValueError):snapshot.build(self.request('unknown'))
        with self.assertRaises(ValueError):snapshot.build(self.request(grants={'current':{'operator':'wrong'}}))
    def test_delegation_cannot_bypass_parent_persisted_conflict(self):
        owner=snapshot.build(self.request())['bindings']['current']
        self.db.execute("UPDATE sessions SET user_id='two' WHERE id='current'");self.db.commit()
        result=snapshot.build(self.request('other',grants={'current':owner}))
        self.assertNotIn('child',{row['session_id'] for row in result['snapshot']['sessions']})
        with self.assertRaises(ValueError):snapshot.build(self.request('child',grants={'current':owner}))
    def test_technical_principal_requires_exact_explicit_mapping(self):
        self.db.execute("UPDATE sessions SET source='hayate_webui',user_id='hayate-webui-owner' WHERE id IN ('current','earlier')");self.db.commit()
        with self.assertRaises(ValueError):snapshot.build(self.request())
        mapping={'source':'hayate_webui','user':'hayate-webui-owner','profile':'profile','transport':'profile','scope':'','operator':'karsten'}
        result=snapshot.build(self.request(principalMappings=[mapping]))
        self.assertEqual({row['session_id'] for row in result['snapshot']['sessions']},{'current','earlier','child'})
        with self.assertRaises(ValueError):snapshot.build(self.request(principalMappings=[{**mapping,'profile':'different'}]))
        self.db.execute("UPDATE sessions SET chat_type='group' WHERE id='current'");self.db.commit()
        with self.assertRaises(ValueError):snapshot.build(self.request(principalMappings=[mapping]))
    def test_unrelated_malformed_identity_is_excluded(self):
        self.db.execute("UPDATE sessions SET origin_json='[]' WHERE id='other'");self.db.commit()
        self.assertEqual(len(snapshot.build(self.request())['snapshot']['sessions']),3)
        self.db.execute("UPDATE sessions SET model_config='{' WHERE id='earlier'");self.db.commit()
        self.assertEqual(len(snapshot.build(self.request())['snapshot']['sessions']),2)
        self.db.execute("UPDATE sessions SET origin_json='[]' WHERE id='current'");self.db.commit()
        with self.assertRaises(ValueError):snapshot.build(self.request())
    def test_plugin_sql_search_state_and_rejection(self):
        class State:
            data={}
            def get(self,key,default=None):return self.data.get(key,default)
            def set(self,key,value):self.data[key]=value
        class Context:
            state=State(); hooks={}; tools={}
            def get_config(ctx,key,default=None):return {'database':str(self.file),'agent':'test'}.get(key,default)
            def register_hook(ctx,name,callback):ctx.hooks[name]=callback
            def register_tool(ctx,**kw):ctx.tools[kw['name']]=kw['handler']
        ctx=Context();plugin.register(ctx);invoke=ctx.tools['plugin_session_query']
        found=json.loads(invoke({'op':'search','search':'PRIOR_APPROACH'},session_id='current'))
        self.assertTrue(found['ok']);self.assertEqual(len(found['rows']),1)
        self.assertEqual(found['rows'][0]['session_id'],'earlier')
        self.assertIn('earlier',ctx.state.data['operator-grants'])
        result=json.loads(invoke({'op':'sql','sql':'SELECT count(*) AS n FROM sessions'},session_id='current'))
        self.assertEqual(result['rows'][0]['n'],3)
        status=json.loads(invoke({'op':'status'},session_id='child'));self.assertEqual(status['persistentIndexBytes'],0)
        self.assertFalse(json.loads(invoke({'op':'sql','sql':"ATTACH DATABASE '/tmp/a' AS a"},session_id='current'))['ok'])
        self.assertFalse(json.loads(invoke({'op':'status','database':'/etc/passwd'},session_id='current'))['ok'])
        self.assertFalse(json.loads(invoke({'op':'status'},session_id='group'))['ok'])

if __name__=='__main__':unittest.main()
