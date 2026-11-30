import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CollaborationClient } from '../src/lib/editor/collaboration';
import {
  Y,
  initializeDocument,
  applyBlocks,
  captureDocument,
  readBlocks,
} from '../../self-host/shared/document';
import type { Block } from '../src/lib/editor/types';

const blocks = (text: string): Block[] => [
  {
    id: 'first',
    type: 'paragraph',
    props: {},
    content: [{ type: 'text', text, styles: {} }],
    children: [],
  },
];
test('chrome reads preserve the editor baseline while local composition and remote input overlap', () => {
  // Exercise document-facing client methods without opening a browser socket.
  const client = Object.create(CollaborationClient.prototype) as CollaborationClient;
  const doc = new Y.Doc();
  Object.defineProperty(client, 'doc', { value: doc });
  try {
    initializeDocument(doc, blocks('시작'));
    client.getBlocks(); // The editor starts composing from this baseline.
    applyBlocks(doc, captureDocument(doc), blocks('시작 원격'));
    assert.ok(JSON.stringify(client.peekBlocks()).includes('원격'));
    client.edit(blocks('시작 한글'));
    const text = JSON.stringify(readBlocks(doc));
    assert.ok(
      text.includes('원격'),
      'Reading blank-page eligibility must not make the local composition delete a remote insertion',
    );
    assert.ok(text.includes('한글'));
  } finally {
    doc.destroy();
  }
});
