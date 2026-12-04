const test = require('node:test');
const assert = require('node:assert/strict');

const { requireWithMocks } = require('./wsTestHarness');

function loadInbox(items, pages = []) {
  let scanInput = null;
  let pageIndex = 0;
  class ScanCommand {
    constructor(input) {
      this.input = input;
    }
  }

  const inbox = requireWithMocks('../lambda/whatsappInbox', {
    '@aws-sdk/client-dynamodb': {
      DynamoDBClient: class DynamoDBClient {},
    },
    '@aws-sdk/lib-dynamodb': {
      DynamoDBDocumentClient: {
        from() {
          return {
            async send(command) {
              scanInput = command.input;
              const page = pageIndex++;
              return { Items: page === 0 ? items : pages[page - 1], LastEvaluatedKey: page < pages.length ? { messageId: `page-${page + 1}` } : undefined };
            },
          };
        },
      },
      ScanCommand,
    },
  });

  return { inbox, getScanInput: () => scanInput };
}

test('WhatsApp inbox returns newest matching messages with public fields only', async () => {
  process.env.WHATSAPP_MESSAGE_TABLE = 'messages-table';
  const { inbox, getScanInput } = loadInbox([
    {
      messageId: 'old', sender: '972500000001', question: 'Old question', answer: 'Old answer',
      status: 'answered', createdAt: '2026-09-12T10:00:00.000Z', expiresAt: 123, processingExpiresAt: 456,
    },
    {
      messageId: 'new', sender: '972500000002', question: 'Camera setup', answer: 'Open settings',
      sources: ['camera-guide.pdf'], status: 'answered', createdAt: '2026-09-14T10:00:00.000Z', updatedAt: '2026-09-14T10:00:02.000Z',
    },
    {
      messageId: 'failed', sender: '972500000003', question: 'Camera failure', status: 'error',
      error: 'Bedrock unavailable', createdAt: '2026-09-13T10:00:00.000Z',
    },
    {
      messageId: 'pending-system:972500000002', itemType: 'pending-system', sender: '972500000002',
      pendingQuestion: 'Camera setup', createdAt: '2026-09-14T10:00:01.000Z',
    },
  ]);

  const result = await inbox.listWhatsAppMessages({ status: 'answered', search: 'camera', limit: '10' });

  assert.equal(getScanInput().TableName, 'messages-table');
  assert.equal(getScanInput().Limit, 500);
  assert.deepEqual(result, {
    messages: [{
      messageId: 'new',
      sender: '972500000002',
      question: 'Camera setup',
      answer: 'Open settings',
      sources: ['camera-guide.pdf'],
      status: 'answered',
      error: null,
      createdAt: '2026-09-14T10:00:00.000Z',
      updatedAt: '2026-09-14T10:00:02.000Z',
    }],
    hasMore: false,
  });
});

test('WhatsApp inbox searches every scan page before selecting the newest results', async () => {
  const { inbox, getScanInput } = loadInbox([
    { messageId: 'old', status: 'answered', createdAt: '2026-01-01T00:00:00.000Z' },
  ], [[], [
    { messageId: 'newest', status: 'answered', createdAt: '2026-12-04T00:00:00.000Z' },
  ]]);
  const result = await inbox.listWhatsAppMessages({ limit: '1' });
  assert.equal(result.messages[0].messageId, 'newest');
  assert.equal(result.hasMore, true);
  assert.deepEqual(getScanInput().ExclusiveStartKey, { messageId: 'page-2' });
});

test('WhatsApp inbox caps results and reports additional records', async () => {
  const items = Array.from({ length: 105 }, (_, index) => ({
    messageId: `message-${index}`,
    status: 'answered',
    createdAt: new Date(Date.UTC(2026, 8, 14, 0, index)).toISOString(),
  }));
  const { inbox } = loadInbox(items);

  const result = await inbox.listWhatsAppMessages({ limit: '500' });

  assert.equal(result.messages.length, 100);
  assert.equal(result.messages[0].messageId, 'message-104');
  assert.equal(result.hasMore, true);
});