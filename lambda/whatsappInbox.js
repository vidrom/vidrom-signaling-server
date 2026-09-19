const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, ScanCommand } = require('@aws-sdk/lib-dynamodb');

const client = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

const MAX_SCAN_ITEMS = 500;
const MAX_RESULTS = 100;

function normalizeLimit(value) {
  const parsed = Number.parseInt(value || '', 10);
  if (!Number.isFinite(parsed)) return 50;
  return Math.min(Math.max(parsed, 1), MAX_RESULTS);
}

function toInboxMessage(item) {
  return {
    messageId: item.messageId,
    sender: item.sender || null,
    question: item.question || null,
    answer: item.answer || null,
    sources: Array.isArray(item.sources) ? item.sources : [],
    status: item.status || 'unknown',
    error: item.error || null,
    createdAt: item.createdAt || null,
    updatedAt: item.updatedAt || null,
  };
}

function matchesSearch(item, search) {
  if (!search) return true;
  const searchable = [item.sender, item.question, item.answer, ...(item.sources || [])]
    .map((value) => typeof value === 'string' ? value : JSON.stringify(value))
    .join(' ')
    .toLocaleLowerCase();
  return searchable.includes(search.toLocaleLowerCase());
}

async function listWhatsAppMessages(queryParams = {}) {
  const limit = normalizeLimit(queryParams.limit);
  const result = await client.send(new ScanCommand({
    TableName: process.env.WHATSAPP_MESSAGE_TABLE,
    Limit: MAX_SCAN_ITEMS,
    ProjectionExpression: '#messageId, #itemType, #sender, #question, #answer, #sources, #status, #error, #createdAt, #updatedAt',
    ExpressionAttributeNames: {
      '#messageId': 'messageId',
      '#itemType': 'itemType',
      '#sender': 'sender',
      '#question': 'question',
      '#answer': 'answer',
      '#sources': 'sources',
      '#status': 'status',
      '#error': 'error',
      '#createdAt': 'createdAt',
      '#updatedAt': 'updatedAt',
    },
  }));

  const filtered = (result.Items || [])
    .filter((item) => item.itemType !== 'pending-system' && item.status !== 'system-selection')
    .map(toInboxMessage)
    .filter((item) => !queryParams.status || item.status === queryParams.status)
    .filter((item) => matchesSearch(item, queryParams.search))
    .sort((left, right) => String(right.createdAt || '').localeCompare(String(left.createdAt || '')));

  return {
    messages: filtered.slice(0, limit),
    hasMore: filtered.length > limit || Boolean(result.LastEvaluatedKey),
  };
}

module.exports = { listWhatsAppMessages };