const assert = require('node:assert/strict');
const test = require('node:test');

const { requireWithMocks } = require('./wsTestHarness');

function loadKnowledgeBase(responses = []) {
  const commands = [];
  class Command {
    constructor(input) { this.input = input; }
  }
  const knowledgeBase = requireWithMocks('../lambda/knowledgeBase', {
    '@aws-sdk/client-dynamodb': { DynamoDBClient: class DynamoDBClient {} },
    '@aws-sdk/lib-dynamodb': {
      DeleteCommand: class DeleteCommand extends Command {},
      GetCommand: class GetCommand extends Command {},
      PutCommand: class PutCommand extends Command {},
      ScanCommand: class ScanCommand extends Command {},
      DynamoDBDocumentClient: {
        from() {
          return {
            async send(command) {
              commands.push(command);
              return responses.shift() || {};
            },
          };
        },
      },
    },
  });
  return { commands, knowledgeBase };
}

test('creates a normalized draft Knowledge Base entry with operator attribution', async () => {
  process.env.KNOWLEDGE_BASE_TABLE = 'knowledge-table';
  const { commands, knowledgeBase } = loadKnowledgeBase();

  const entry = await knowledgeBase.createKnowledgeEntry({
    question: ' How do I reset the panel? ',
    answer: ' Open settings. ',
    systems: ['DV93', 'dv93'],
    keywords: [' reset ', 'panel'],
  }, { email: 'admin@example.com' });

  assert.match(entry.id, /^[0-9a-f-]{36}$/);
  assert.equal(entry.question, 'How do I reset the panel?');
  assert.equal(entry.answer, 'Open settings.');
  assert.deepEqual(entry.systems, ['dv93']);
  assert.deepEqual(entry.keywords, ['reset', 'panel']);
  assert.equal(entry.status, 'draft');
  assert.equal(entry.createdBy, 'admin@example.com');
  assert.equal(commands[0].input.TableName, 'knowledge-table');
});

test('lists entries from every scan page', async () => {
  const { commands, knowledgeBase } = loadKnowledgeBase([
    { Items: [{ id: 'a', question: 'A', answer: 'A', systems: ['all'], status: 'draft', updatedAt: '2026-01-01' }], LastEvaluatedKey: { id: 'a' } },
    { Items: [{ id: 'b', question: 'B', answer: 'B', systems: ['all'], status: 'draft', updatedAt: '2026-01-02' }] },
  ]);

  const result = await knowledgeBase.listKnowledgeEntries();

  assert.deepEqual(result.entries.map(({ id }) => id), ['b', 'a']);
  assert.deepEqual(commands[1].input.ExclusiveStartKey, { id: 'a' });
});

test('rejects invalid Knowledge Base values before writing', async () => {
  const { commands, knowledgeBase } = loadKnowledgeBase();

  const result = await knowledgeBase.createKnowledgeEntry({
    question: 'Question', answer: 'Answer', systems: ['all', 'dv93'], status: 'published',
  }, { userId: 'admin-1' });

  assert.deepEqual(result, { error: 'all cannot be combined with specific systems', status: 400 });
  assert.equal(commands.length, 0);
});

test('preview returns the best published answer for the selected system', async () => {
  const { knowledgeBase } = loadKnowledgeBase([{ Items: [
    { id: 'draft', question: 'Reset panel', answer: 'Draft', keywords: [], systems: ['dv93'], status: 'draft', updatedAt: '2026-01-01' },
    { id: 'other', question: 'Reset panel settings', answer: 'DVT answer', keywords: ['restart'], systems: ['dvt100'], status: 'published', updatedAt: '2026-01-02' },
    { id: 'match', question: 'How to reset panel', answer: 'DV93 answer', keywords: ['settings'], systems: ['dv93'], status: 'published', updatedAt: '2026-01-03' },
  ] }]);

  const result = await knowledgeBase.previewKnowledgeAnswer({
    question: 'reset panel settings', system: 'dv93',
  });

  assert.deepEqual(result, {
    matched: true,
    answer: 'DV93 answer',
    entryId: 'match',
    question: 'How to reset panel',
  });
});

test('updates and deletes only existing entries', async () => {
  const existing = {
    id: 'entry-1', question: 'Question', answer: 'Answer', systems: ['all'], keywords: [],
    language: 'auto', status: 'draft', createdAt: '2026-01-01', createdBy: 'first@example.com',
  };
  const { commands, knowledgeBase } = loadKnowledgeBase([{ Item: existing }, {}]);

  const updated = await knowledgeBase.updateKnowledgeEntry('entry-1', {
    answer: 'Updated answer', status: 'published',
  }, { email: 'second@example.com' });
  const deleted = await knowledgeBase.deleteKnowledgeEntry('entry-1');

  assert.equal(updated.answer, 'Updated answer');
  assert.equal(updated.status, 'published');
  assert.equal(updated.createdBy, 'first@example.com');
  assert.equal(updated.updatedBy, 'second@example.com');
  assert.equal(commands[1].input.ConditionExpression, 'attribute_exists(id)');
  assert.deepEqual(deleted, { success: true });
});