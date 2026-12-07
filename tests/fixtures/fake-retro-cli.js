'use strict';
// The suite's model for the weekly retrospective (#612): it reads the prompt and names the first loss offered.
let prompt = '';
process.stdin.on('data', (d) => { prompt += d; }).on('end', () => {
  const id = (/^- id (\w+):/m.exec(prompt) || [])[1];
  const answer = { judgement: 'A fake judgement.', losses: id ? [{ id, change: 'A fake change.' }] : [] };
  process.stdout.write(JSON.stringify({ is_error: false, result: JSON.stringify(answer) }));
});
