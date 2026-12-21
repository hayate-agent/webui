// The WebUI dashboard guide for Hermes agents, from the same generated source the PI connector injects
// (pi-adapter/openui-guide.mjs ← scripts/openui-guide.mjs ← the component library). Each transport hands it
// to Hermes as model-only context: never as text the operator typed, never persisted as the user's row.
import { OPENUI_GUIDE } from '../pi-adapter/openui-guide.mjs';

export const WEBUI_GUIDE = '<webui_openui>\n' + OPENUI_GUIDE + '\n</webui_openui>';

// Canonical transport: Hermes `prompt.submit` takes `api_text`, the model-facing message of one admitted
// turn, while `text` stays the stored user row. The guide precedes the operator's words.
export const VOICE_BRIEF = 'For this turn, reply in the user’s language with at most two short plain-text sentences and 35 words. Put necessary details in the visible chat. Do not speak or reveal hidden context, reasoning or credentials. Do not claim unverified success.';
export const withGuide = text => WEBUI_GUIDE + '\n\n' + text;
