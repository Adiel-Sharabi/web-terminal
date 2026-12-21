// @ts-check
// #770 - lib/spawn-store.js keeps a service session's name (`_services`): written at once, kept across a hot
// reload (load() of the same file), dropped with the session, and NEVER inherited - a child of a service
// session, or a session that replaces one, is an ordinary one. A scratch file; no server.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, expect } = require('@playwright/test');
const { createSpawnStore } = require('../lib/spawn-store');

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const C = '00000000-0000-4000-8000-00000000000c';

function scratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-svc-'));
  const file = path.join(dir, 'spawned-sessions.json');
  const open = () => createSpawnStore({ file, log: () => {} });
  return { dir, file, open };
}

test.describe('#770 spawn-store: the service name of a session', () => {
  test('markService stores a name, clears with null, and refuses a bad one without touching the store', () => {
    const { dir, open } = scratch();
    try {
      const s = open();
      expect(s.service(A)).toBeNull();
      expect(s.markService(A, 'duet-bridge')).toBe(true);
      expect(s.service(A)).toBe('duet-bridge');
      expect(s.markService(A, 'Bad Name')).toBe(false);
      expect(s.markService(A, true)).toBe(false);
      expect(s.service(A)).toBe('duet-bridge'); // a refused value changed nothing
      expect(s.markService(A, null)).toBe(true);
      expect(s.service(A)).toBeNull();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('it is on disk at once and survives a load of the same file (a hot reload)', () => {
    const { dir, file, open } = scratch();
    try {
      open().markService(A, 'duet-bridge');
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))._services[A]).toMatchObject({ service: 'duet-bridge' });
      expect(open().service(A)).toBe('duet-bridge');
      // Clearing it removes the key (an empty table is not written).
      const s = open(); s.markService(A, null);
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))._services).toBeUndefined();
      expect(open().service(A)).toBeNull();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('forget drops it, prune drops a gone session but keeps a live one', () => {
    const { dir, open } = scratch();
    try {
      const s = open();
      s.markService(A, 'duet-bridge'); s.markService(B, 'other-service');
      s.forget(A);
      expect(s.service(A)).toBeNull();
      expect(s.service(B)).toBe('other-service');
      s.prune(new Set([B]), Date.now() + 1000); // B is live: kept
      expect(s.service(B)).toBe('other-service');
      s.prune(new Set(), Date.now() + 1000); // B is gone
      expect(s.service(B)).toBeNull();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('a session that was created after the list was read is not pruned (the list cannot judge it)', () => {
    const { dir, open } = scratch();
    try {
      const s = open();
      const listedAt = Date.now() - 5000;
      s.markService(A, 'duet-bridge'); // made now, after the list
      s.prune(new Set(), listedAt);
      expect(s.service(A)).toBe('duet-bridge');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('it is NOT inherited: a hand-off successor and a child of a service session are ordinary', () => {
    const { dir, open } = scratch();
    try {
      const s = open();
      s.markService(A, 'duet-bridge');
      s.created(B, 'agent', A); // B was opened by the service session A
      expect(s.service(B)).toBeNull();
      s.inherit(A, C); // C replaces A
      expect(s.service(C)).toBeNull();
      expect(s.service(A)).toBe('duet-bridge');
      // And the wire field of the spawn row never carries it (one copy of the fact: spawnStore.service).
      expect(JSON.stringify(s.field(A) || {})).not.toContain('duet-bridge');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
