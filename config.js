/* ==========================================================================
   ¹²ßñàké — settings you can edit.  Loaded before every other script.
   ========================================================================== */
window.SNAKE_CONFIG = {
  /* Google sign-in
     Paste your OAuth 2.0 "Web application" Client ID here (README → Google sign-in).
     It looks like  1234567890-abcdefg.apps.googleusercontent.com
     Leave it empty and the game still works: players use "Play as guest". */
  googleClientId: '',

  /* Graphics: 'auto' | 'high' | 'medium' | 'low'.
     'auto' starts high and steps down by itself if the device can't hold ~45 fps.
     Players can also pick a level in Settings. */
  quality: 'auto',

  /* Rival snakes skip one move in every N moves (4 = they move at 75 % of your speed). */
  rivalSkipEvery: 4,

  /* Press F3 in-game to toggle a small FPS / quality readout. */
  debug: false,
};
