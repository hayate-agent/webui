// What the page needs to recognise an agent app without loading it (the program itself lives in agent-app.js, inside the lazy dashboard bundle).
export const APP_LANG = 'hayate-app';
/** Stage sources are plain strings; an app source carries this marker so the stage can tell it from an openui program. */
export const APP_MARK = '\u2063hayate-app\n';
export const isAppFence = code => /(^|\s)language-hayate-app(\s|$)/.test(code?.className ?? '');
export const isAppSource = source => typeof source === 'string' && source.startsWith(APP_MARK);
export const appSource = source => isAppSource(source) ? source.slice(APP_MARK.length) : source;
