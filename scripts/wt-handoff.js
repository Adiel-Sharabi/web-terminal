#!/usr/bin/env node
'use strict';
// Post this session's hand-off verdict (#340).
//
// Run by the AGENT, only when web-terminal's hand-off prompt asks for it
// (lib/handoff.js wrapUpPrompt), after it has written the brief file the prompt named:
//
//   node scripts/wt-handoff.js <<'EOF'
//   {"canClose": true, "why": "everything is committed and pushed"}
//   EOF
//
//   node scripts/wt-handoff.js ask
//
// #630 - run by a child session web-terminal told to hand itself off, at a finished step: it
// then ends its turn, and the ordinary hand-off (wrap-up prompt, successor) starts.
//
// canClose false = closing this session now would lose something (uncommitted or
// unpushed work, a worktree only it knows about); the server then starts the successor
// but keeps this session open. Transport and credential: lib/session-post.js.

const { postFromStdin, postJson } = require('../lib/session-post');

const ask = process.argv[2] === 'ask';
(ask
  ? postJson('wt-handoff', 'handoff-ask', {}, () => {
    console.log('recorded. End your turn now: the hand-off starts when it ends, and you will be asked for a brief. '
      + 'If another turn starts first, run this again at your next finished step.');
  })
  : postFromStdin('wt-handoff', 'handoff-report', (j) => {
    console.log(`hand-off verdict received (${j.canClose ? 'can close' : 'will be kept open'}). `
      + (j.recheck ? 'This session needs nothing more.' : 'A fresh session is starting from your brief; this session needs nothing more.'));
  })
).then((c) => process.exit(c));
