// Legacy save helpers: mobile-number normalising and the progress key format.
// (The old version of this test required game.js, which can't load outside a browser,
//  and expected a "91" prefix that the helper deliberately strips.)
const { normalizeMobileNumber, buildProgressKey } = require('./progressStorage.js');

if (normalizeMobileNumber('+91 98765 43210') !== '9876543210') {
  throw new Error('normalizeMobileNumber failed for Indian mobile format');
}
if (normalizeMobileNumber('98765-43210') !== '9876543210') {
  throw new Error('normalizeMobileNumber failed for a dashed number');
}
if (normalizeMobileNumber('') !== '') {
  throw new Error('normalizeMobileNumber should return an empty string for no input');
}
if (buildProgressKey('9876543210') !== 'snake_game_progress:9876543210') {
  throw new Error('buildProgressKey failed');
}

console.log('save-progress test passed');
