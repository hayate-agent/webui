import { schema as s, fail } from './contract.mjs';

const sha = {type:'string',pattern:'^(?:[a-f0-9]{40}|[a-f0-9]{64})$'};
const login = {type:'string',pattern:'^[a-zA-Z0-9_.-]{1,80}$'};
const head = s.obj({url:s.str,sha},['url','sha']);
const receipt = s.obj({url:s.str,sha,login,reviewId:{type:'integer',minimum:1}},['url','sha','login','reviewId']);
export const reviewFields = {
  technicalReviewer:{type:'boolean'},
  account:login,
};
export const heads = {type:'array',items:head,minItems:1,maxItems:16};
export const receipts = {type:'array',items:receipt,minItems:1,maxItems:16};
export const sameHeads = (a,b) => a?.length === b?.length && a.every((h,i)=>h.url===b[i].url && h.sha===b[i].sha);
export function delivery(t) {
  return t.evidence ? [t.evidence,...(t.board?.additionalHeads ?? [])].map(({url,sha})=>({url,sha})) : [];
}
export function validateHeads(items) {
  if (!items.length || new Set(items.map(h=>h.url.toLowerCase())).size!==items.length ||
      items.some(h=>!/^https:\/\/[a-zA-Z0-9.-]+(?::\d+)?\/[\w.-]+\/[\w.-]+\/pulls\/[1-9]\d*$/.test(h.url) || new URL(h.url).href!==h.url))
    fail('invalid_input','Expected unique canonical HTTPS pull request URLs');
}
// Agent claims are never a formal approval. A trusted operator must verify the
// authenticated Forgejo accounts, official verdicts and CI at all listed heads.
export function verified(t,capacity) {
  const peer=t.board?.peer;
  if (!peer?.account || peer.reviewer===t.board.implementer) return false;
  const profile=capacity(peer.reviewer);
  if (profile.technicalReviewer===false || profile.account!==peer.account ||
      capacity(t.board.implementer).account?.toLowerCase()===peer.account.toLowerCase()) return false;
  return peer.verdict==='approved' && !peer.pending && !!peer.verifiedBy && sameHeads(delivery(t),peer.receipts);
}
export function requiresVerification(t) {
  return !!(t.board?.formalReview || t.board?.additionalHeads?.length || t.board?.peer?.account);
}
