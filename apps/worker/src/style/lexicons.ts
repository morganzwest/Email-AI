/**
 * Manifest section 10.2. Frozen arrays. A lexicon change is a code change with
 * a test update, never a runtime configuration.
 */

export const HEDGES = Object.freeze([
  'perhaps',
  'possibly',
  'it might be',
  'i think',
  'i believe',
  'fairly',
  'somewhat',
  'a little',
  'probably',
  'i would suggest',
  'it may be worth',
  'potentially',
  'i wonder if',
  'if that works',
  'when you get a chance',
]);

export const DIRECTIVES = Object.freeze([
  'please',
  'can you',
  'could you',
  'i need',
  'we need',
  'let us',
  "let's",
  'ensure',
  'make sure',
  'send me',
  'confirm',
  'action',
  'by end of',
]);

export const GRATITUDE = Object.freeze([
  'thanks',
  'thank you',
  'appreciated',
  'grateful',
  'much appreciated',
]);

export const APOLOGIES = Object.freeze(['sorry', 'apologies', 'apologise', 'my apologies', 'regret']);

export const PLEASANTRIES = Object.freeze([
  'hope you are well',
  'hope this finds you',
  'hope you had',
  'good to speak',
  'great to meet',
  'trust you are well',
]);

export const ACKNOWLEDGEMENTS = Object.freeze([
  'thanks for',
  'noted',
  'received',
  'understood',
  'appreciate the',
  'thanks for flagging',
  'got it',
]);

export const DISCLAIMERS = Object.freeze([
  'this email and any attachments',
  'confidentiality notice',
  'please consider the environment',
  'if you are not the intended recipient',
  'registered in england',
  'sent from my',
  'unsubscribe',
  'view this email in your browser',
]);

export const CONTRACTIONS = Object.freeze([
  "don't",
  "won't",
  "can't",
  "i'm",
  "we're",
  "it's",
  "that's",
  "i'll",
  "we'll",
  "you're",
  "there's",
  "let's",
  "doesn't",
  "isn't",
  "haven't",
]);

/** Local parts that mark a sender as automated (manifest 8.2). */
export const AUTOMATED_LOCAL_PART = /^(no-?reply|do-?not-?reply|notifications?|alerts?|noreply)/i;

/** Senders that mark a message as system class (manifest 8.2). */
export const SYSTEM_LOCAL_PARTS = Object.freeze(['postmaster', 'mailer-daemon', 'mailerdaemon']);
