/**
 * Covers the strongest insults in what people write to each other (delivery chat, review comments):
 * the first letter stays and the rest becomes stars. Whole words only, so ordinary words and names
 * that contain one are left alone. It is a first line, not a judge: anyone can still be reported.
 */
const WORDS = [
  'fuck', 'fucks', 'fucked', 'fucker', 'fuckers', 'fucking', 'motherfucker', 'motherfuckers', 'motherfucking',
  'shit', 'shits', 'bullshit', 'bitch', 'bitches', 'bastard', 'bastards', 'asshole', 'assholes', 'arsehole',
  'cunt', 'cunts', 'dickhead', 'whore', 'whores', 'slut', 'sluts', 'prick', 'wanker',
  'nigger', 'niggers', 'nigga', 'niggas', 'faggot', 'faggots', 'fag', 'retard', 'retarded',
  // Common Nigerian insults of the same strength.
  'ashawo', 'ashewo', 'olosho', 'oloshi', 'werey', 'mumu', 'olodo',
];
const PATTERN = new RegExp(`(?<![\\p{L}\\p{N}])(${WORDS.join('|')})(?![\\p{L}\\p{N}])`, 'giu');

export function cleanWords(text: string): string {
  return text.replace(PATTERN, (w) => w[0] + '*'.repeat(w.length - 1));
}
