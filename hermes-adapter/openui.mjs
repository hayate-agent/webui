// The WebUI dashboard guide for Hermes agents, from the same generated source the PI connector injects
// (pi-adapter/openui-guide.mjs ← scripts/openui-guide.mjs ← the component library). Each transport hands it
// to Hermes as model-only context: never as text the operator typed, never persisted as the user's row.
import { OPENUI_GUIDE } from '../pi-adapter/openui-guide.mjs';

export const WEBUI_GUIDE = '<webui_openui>\n' + OPENUI_GUIDE + '\n</webui_openui>';

// Canonical transport: Hermes `prompt.submit` takes `api_text`, the model-facing message of one admitted
// turn, while `text` stays the stored user row. The guide precedes the operator's words.
export const withGuide = text => WEBUI_GUIDE + '\n\n' + text;
