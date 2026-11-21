const { randomUUID } = require('node:crypto');
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  ScanCommand,
} = require('@aws-sdk/lib-dynamodb');

const client = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

const VALID_STATUSES = new Set(['draft', 'published', 'disabled']);
const VALID_SYSTEMS = new Set(['all', 'dv91', 'dv93', 'dv95', 'dvt100', 'dvt102', 'dvt104']);
const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'how', 'i',
  'in', 'is', 'it', 'of', 'on', 'or', 'that', 'the', 'this', 'to', 'what',
  'when', 'where', 'which', 'who', 'why', 'with', 'you', 'your',
]);
const MAX_ENTRIES = 500;

function error(message, status = 400) {
  return { error: message, status };
}

function normalizeEntry(body, existing = null) {
  const question = String(body.question ?? existing?.question ?? '').trim();
  const answer = String(body.answer ?? existing?.answer ?? '').trim();
  const language = String(body.language ?? existing?.language ?? 'auto').trim().toLocaleLowerCase();
  const status = String(body.status ?? existing?.status ?? 'draft').trim().toLocaleLowerCase();
  const suppliedSystems = body.systems ?? existing?.systems ?? ['all'];
  const suppliedKeywords = body.keywords ?? existing?.keywords ?? [];

  if (!question || question.length > 1000) return error('question is required and must be at most 1000 characters');
  if (!answer || answer.length > 4000) return error('answer is required and must be at most 4000 characters');
  if (!['auto', 'en', 'he'].includes(language)) return error('language must be auto, en, or he');
  if (!VALID_STATUSES.has(status)) return error('status must be draft, published, or disabled');
  if (!Array.isArray(suppliedSystems) || suppliedSystems.length === 0) return error('systems must contain at least one value');
  const systems = [...new Set(suppliedSystems.map((value) => String(value).trim().toLocaleLowerCase()))];
  if (systems.some((value) => !VALID_SYSTEMS.has(value))) return error('systems contains an unsupported intercom system');
  if (systems.includes('all') && systems.length > 1) return error('all cannot be combined with specific systems');
  if (!Array.isArray(suppliedKeywords)) return error('keywords must be an array');
  const keywords = [...new Set(suppliedKeywords
    .map((value) => String(value).trim())
    .filter(Boolean))];
  if (keywords.length > 20 || keywords.some((value) => value.length > 80)) {
    return error('keywords supports up to 20 values of at most 80 characters');
  }

  return { question, answer, language, status, systems, keywords };
}

function tokenize(value) {
  return String(value || '')
    .toLocaleLowerCase()
    .match(/[\p{L}\p{N}]+/gu)
    ?.filter((token) => token.length > 1 && !STOP_WORDS.has(token)) || [];
}

function scoreEntry(question, entry) {
  const queryTokens = [...new Set(tokenize(question))];
  if (queryTokens.length === 0) return 0;
  const entryTokens = new Set(tokenize(`${entry.question} ${(entry.keywords || []).join(' ')}`));
  const matches = queryTokens.filter((token) => entryTokens.has(token)).length;
  const requiredMatches = Math.min(2, queryTokens.length);
  if (matches < requiredMatches || matches / queryTokens.length < 0.5) return 0;
  return matches / queryTokens.length;
}

function findBestEntry(question, entries, system = null) {
  return entries
    .filter((entry) => entry.status === 'published')
    .filter((entry) => entry.systems.includes('all') || (system && entry.systems.includes(system)))
    .map((entry) => ({ entry, score: scoreEntry(question, entry) }))
    .filter(({ score }) => score > 0)
    .sort((left, right) => right.score - left.score || String(right.entry.updatedAt).localeCompare(String(left.entry.updatedAt)))[0]?.entry || null;
}

async function scanEntries() {
  // A single Scan page stops at 1 MB, so follow LastEvaluatedKey (bounded by MAX_ENTRIES).
  const items = [];
  let exclusiveStartKey;
  do {
    const result = await client.send(new ScanCommand({
      TableName: process.env.KNOWLEDGE_BASE_TABLE,
      Limit: MAX_ENTRIES - items.length,
      ExclusiveStartKey: exclusiveStartKey,
    }));
    items.push(...(result.Items || []));
    exclusiveStartKey = result.LastEvaluatedKey;
  } while (exclusiveStartKey && items.length < MAX_ENTRIES);
  return items;
}

async function listKnowledgeEntries(queryParams = {}) {
  const search = String(queryParams.search || '').trim().toLocaleLowerCase();
  const entries = (await scanEntries())
    .filter((entry) => !queryParams.status || entry.status === queryParams.status)
    .filter((entry) => !queryParams.system || entry.systems?.includes('all') || entry.systems?.includes(queryParams.system))
    .filter((entry) => !search || [entry.question, entry.answer, ...(entry.keywords || [])]
      .join(' ').toLocaleLowerCase().includes(search))
    .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));
  return { entries };
}

async function createKnowledgeEntry(body, operator) {
  const normalized = normalizeEntry(body);
  if (normalized.error) return normalized;
  const now = new Date().toISOString();
  const entry = {
    id: randomUUID(),
    ...normalized,
    createdAt: now,
    updatedAt: now,
    createdBy: operator.email || operator.userId,
    updatedBy: operator.email || operator.userId,
  };
  await client.send(new PutCommand({
    TableName: process.env.KNOWLEDGE_BASE_TABLE,
    Item: entry,
    ConditionExpression: 'attribute_not_exists(id)',
  }));
  return entry;
}

async function updateKnowledgeEntry(id, body, operator) {
  const existingResult = await client.send(new GetCommand({
    TableName: process.env.KNOWLEDGE_BASE_TABLE,
    Key: { id },
    ConsistentRead: true,
  }));
  if (!existingResult.Item) return error('Knowledge Base entry not found', 404);
  const normalized = normalizeEntry(body, existingResult.Item);
  if (normalized.error) return normalized;
  const entry = {
    ...existingResult.Item,
    ...normalized,
    updatedAt: new Date().toISOString(),
    updatedBy: operator.email || operator.userId,
  };
  await client.send(new PutCommand({
    TableName: process.env.KNOWLEDGE_BASE_TABLE,
    Item: entry,
    ConditionExpression: 'attribute_exists(id)',
  }));
  return entry;
}

async function deleteKnowledgeEntry(id) {
  try {
    await client.send(new DeleteCommand({
      TableName: process.env.KNOWLEDGE_BASE_TABLE,
      Key: { id },
      ConditionExpression: 'attribute_exists(id)',
    }));
    return { success: true };
  } catch (deleteError) {
    if (deleteError.name === 'ConditionalCheckFailedException') {
      return error('Knowledge Base entry not found', 404);
    }
    throw deleteError;
  }
}

async function previewKnowledgeAnswer(body) {
  const question = String(body.question || '').trim();
  const system = body.system ? String(body.system).toLocaleLowerCase() : null;
  if (!question) return error('question is required');
  if (system && !VALID_SYSTEMS.has(system)) return error('system is unsupported');
  const entry = findBestEntry(question, await scanEntries(), system);
  return entry
    ? { matched: true, answer: entry.answer, entryId: entry.id, question: entry.question }
    : { matched: false };
}

module.exports = {
  createKnowledgeEntry,
  deleteKnowledgeEntry,
  findBestEntry,
  listKnowledgeEntries,
  previewKnowledgeAnswer,
  updateKnowledgeEntry,
};