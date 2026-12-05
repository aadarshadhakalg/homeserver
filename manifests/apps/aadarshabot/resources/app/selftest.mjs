// Offline checks of the games: node selftest.mjs
import assert from 'node:assert/strict';
import { handleGame, hasActiveGame } from './games.mjs';

const c = 'test@g.us';
assert.match(handleGame(c, '!help', 'राम'), /!joke/);
assert.ok(handleGame(c, '!joke', 'राम'));
assert.equal(handleGame(c, 'hello everyone', 'राम'), null);

handleGame(c, '!guess', 'राम');
assert.ok(hasActiveGame(c));
let won = false;
for (let lo = 1, hi = 100; lo <= hi && !won;) {
  const mid = (lo + hi) >> 1;
  const r = handleGame(c, String(mid), 'राम');
  if (r.includes('🎉')) won = true;
  else if (r.includes('⬆️')) lo = mid + 1;
  else hi = mid - 1;
}
assert.ok(won, 'binary search wins guess');
assert.equal(handleGame(c, '४२', 'राम'), null, 'no game -> numbers ignored');

const q = handleGame(c, '!quiz', 'सीता');
assert.match(q, /A\)/);
let quizDone = false;
for (const x of ['a', 'b', 'c', 'd']) {
  const r = handleGame(c, x, 'सीता');
  if (r?.includes('✅')) { quizDone = true; break; }
}
assert.ok(quizDone);

handleGame(c, '!paheli', 'हरि');
assert.match(handleGame(c, '!uttar', 'हरि'), /उत्तर/);
assert.match(handleGame(c, '!dkk dhunga', 'हरि'), /ढुंगा/);
assert.match(handleGame(c, '!roast @Shyam', 'हरि'), /Shyam/);
assert.match(handleGame(c, '!score', 'हरि'), /राम/);
console.log(handleGame(c, '!score', 'हरि'));
console.log(handleGame(c, '!rashifal', 'हरि'));
console.log('selftest ok');
