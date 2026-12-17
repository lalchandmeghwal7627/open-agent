import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AIMessage } from '@langchain/core/messages';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { buildAgent } from './agent/agent.js';
import { buildTitleAgent } from './agent/titleAgent.js';
import { createApp } from './app.js';
import { ChatModel } from './models/chat.model.js';
import { MessageModel } from './models/message.model.js';
import { UserModel } from './models/user.model.js';
import { ScriptedModel } from './test/scriptedModel.js';

let mongo: MongoMemoryServer;

/** Creates an app whose reply and title agents return scripted messages. */
function scriptedApp(replies: AIMessage[], titles: AIMessage[] = []) {
  return createApp({
    buildAgent: () => buildAgent(new ScriptedModel(replies)),
    buildTitleAgent: () => buildTitleAgent(new ScriptedModel(titles)),
  });
}

async function register(app: ReturnType<typeof createApp>, email: string) {
  const response = await request(app).post('/api/auth/register').send({
    name: 'Student',
    email,
    password: 'valid-pass-123',
  });
  return response.body.data.accessToken as string;
}

function conversationIdFrom(stream: string) {
  return /event: conversation\ndata: \{"conversationId":"([a-f0-9]{24})"/.exec(stream)?.[1] ?? '';
}

describe('conversation API', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all([ChatModel.deleteMany({}), MessageModel.deleteMany({}), UserModel.deleteMany({})]);
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  it('starts a conversation, streams the reply, saves both messages, and saves the AI title', async () => {
    const app = scriptedApp([new AIMessage('The answer is 42.')], [new AIMessage('"Title: The Ultimate Answer."')]);
    const token = await register(app, 'stream@example.com');
    const response = await request(app)
      .post('/api/conversation')
      .set('Authorization', `Bearer ${token}`)
      .send({ content: 'What is the answer?' });
    const chatId = conversationIdFrom(response.text);
    const messages = await MessageModel.find({ chatId }).sort({ createdAt: 1 });
    const savedChat = await ChatModel.findById(chatId);

    expect(response.status).toBe(200);
    expect(response.text).toMatch(/^event: conversation\ndata: \{"conversationId":"[a-f0-9]{24}","title":"New chat"\}/);
    expect(response.text).toContain('event: token');
    expect(response.text).toContain('event: done');
    expect(response.text).toContain(`event: title\ndata: {"conversationId":"${chatId}","title":"The Ultimate Answer"}`);
    expect(messages.map((message) => message.role)).toEqual(['user', 'assistant']);
    expect(messages[1].content).toBe('The answer is 42.');
    expect(savedChat?.title).toBe('The Ultimate Answer');
  });

  it('continues an existing conversation without creating or renaming one', async () => {
    const app = scriptedApp([new AIMessage('Hi!'), new AIMessage('Still here.')], [new AIMessage('Friendly Greeting')]);
    const token = await register(app, 'continue@example.com');
    const first = await request(app).post('/api/conversation').set('Authorization', `Bearer ${token}`)
      .send({ content: 'Hello' });
    const chatId = conversationIdFrom(first.text);
    const second = await request(app).post('/api/conversation').set('Authorization', `Bearer ${token}`)
      .send({ content: 'Are you there?', conversationId: chatId });
    const messages = await MessageModel.find({ chatId }).sort({ createdAt: 1 });

    expect(second.status).toBe(200);
    expect(second.text).toContain(`event: conversation\ndata: {"conversationId":"${chatId}","title":"Friendly Greeting"}`);
    expect(second.text).not.toContain('event: title');
    expect(messages.map((message) => message.content)).toEqual(['Hello', 'Hi!', 'Are you there?', 'Still here.']);
    expect(await ChatModel.countDocuments()).toBe(1);
  });

  it('falls back to the first message when the title agent fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const app = scriptedApp([new AIMessage('Sure.')]);
    const token = await register(app, 'fallback@example.com');
    const content = 'Plan a relaxed three-day weekend itinerary for Kyoto in spring';
    const response = await request(app).post('/api/conversation').set('Authorization', `Bearer ${token}`)
      .send({ content });
    const savedChat = await ChatModel.findById(conversationIdFrom(response.text));

    expect(response.text).toContain('event: done');
    expect(savedChat?.title).toBe(content.slice(0, 40).trim());
    expect(response.text).toContain(`"title":"${content.slice(0, 40).trim()}"`);
  });

  it('lists and gets conversations, and hides conversations owned by another user', async () => {
    const app = scriptedApp([new AIMessage('Hello.')], [new AIMessage('Greeting')]);
    const firstToken = await register(app, 'first@example.com');
    const secondToken = await register(app, 'second@example.com');
    const created = await request(app).post('/api/conversation').set('Authorization', `Bearer ${firstToken}`)
      .send({ content: 'Hi' });
    const chatId = conversationIdFrom(created.text);
    const list = await request(app).get('/api/conversation').set('Authorization', `Bearer ${firstToken}`);
    const get = await request(app).get(`/api/conversation/${chatId}`).set('Authorization', `Bearer ${firstToken}`);
    const messages = await request(app).get(`/api/conversation/${chatId}/messages`)
      .set('Authorization', `Bearer ${firstToken}`);
    const hidden = await request(app).get(`/api/conversation/${chatId}`).set('Authorization', `Bearer ${secondToken}`);
    const hijack = await request(app).post('/api/conversation').set('Authorization', `Bearer ${secondToken}`)
      .send({ content: 'Let me in', conversationId: chatId });

    expect(list.body.data.conversations).toHaveLength(1);
    expect(get.body.data.conversation).toMatchObject({ id: chatId, title: 'Greeting' });
    expect(messages.body.data.messages).toHaveLength(2);
    expect(hidden.status).toBe(404);
    expect(hidden.body.error.code).toBe('CONVERSATION_NOT_FOUND');
    expect(hijack.status).toBe(404);
    expect(hijack.body.error.code).toBe('CONVERSATION_NOT_FOUND');
    expect(await MessageModel.countDocuments({ content: 'Let me in' })).toBe(0);
  });

  it('streams tool lifecycle events and persists tools used', async () => {
    const app = scriptedApp(
      [
        new AIMessage({
          content: '',
          tool_calls: [
            {
              name: 'calculator',
              args: { expression: '18 * 2499 / 100' },
              id: 'tool-call',
              type: 'tool_call',
            },
          ],
        }),
        new AIMessage('The result is 449.82.'),
      ],
      [new AIMessage('Percentage Calculation')],
    );
    const token = await register(app, 'tool@example.com');
    const response = await request(app)
      .post('/api/conversation')
      .set('Authorization', `Bearer ${token}`)
      .send({ content: 'Calculate 18% of 2499.' });
    const assistant = await MessageModel.findOne({ chatId: conversationIdFrom(response.text), role: 'assistant' });

    expect(response.text).toContain('event: tool\ndata: {"name":"calculator","status":"started"}');
    expect(response.text).toContain('event: tool\ndata: {"name":"calculator","status":"finished"}');
    expect(response.text).toContain('"toolsUsed":["calculator"]');
    expect(assistant?.toolsUsed).toEqual(['calculator']);
  });

  it('rejects an empty message or an invalid conversation id before beginning the SSE stream', async () => {
    const app = createApp();
    const token = await register(app, 'empty@example.com');
    const empty = await request(app).post('/api/conversation').set('Authorization', `Bearer ${token}`)
      .send({ content: '   ' });
    const badId = await request(app).post('/api/conversation').set('Authorization', `Bearer ${token}`)
      .send({ content: 'Hello', conversationId: 'not-an-id' });

    expect(empty.status).toBe(400);
    expect(empty.body.error.code).toBe('VALIDATION_ERROR');
    expect(badId.status).toBe(400);
    expect(badId.body.error.details).toContainEqual({ field: 'conversationId', message: 'Invalid conversation id' });
    expect(await ChatModel.countDocuments()).toBe(0);
  });

  it('updates a conversation title for its owner', async () => {
    const app = createApp();
    const token = await register(app, 'rename@example.com');
    const user = await UserModel.findOne({ email: 'rename@example.com' });

    if (!user) throw new Error('User not found');

    const chat = await ChatModel.create({
      userId: user._id,
      title: 'Old title',
    });

    const response = await request(app)
      .patch(`/api/conversation/${chat._id}/title`)
      .set('Authorization', `Bearer ${token}`)
      .send({ title: 'Updated title' });

    const savedChat = await ChatModel.findById(chat._id);

    expect(response.status).toBe(200);
    expect(response.body.data.conversation.title).toBe('Updated title');
    expect(savedChat?.title).toBe('Updated title');
  });

  it('rejects an invalid conversation title', async () => {
    const app = createApp();
    const token = await register(app, 'invalid-title@example.com');
    const user = await UserModel.findOne({ email: 'invalid-title@example.com' });

    if (!user) throw new Error('User not found');

    const chat = await ChatModel.create({
      userId: user._id,
      title: 'Original title',
    });

    const emptyTitle = await request(app)
      .patch(`/api/conversation/${chat._id}/title`)
      .set('Authorization', `Bearer ${token}`)
      .send({ title: '   ' });

    const longTitle = await request(app)
      .patch(`/api/conversation/${chat._id}/title`)
      .set('Authorization', `Bearer ${token}`)
      .send({ title: 'A'.repeat(81) });

    expect(emptyTitle.status).toBe(400);
    expect(emptyTitle.body.error.code).toBe('VALIDATION_ERROR');

    expect(longTitle.status).toBe(400);
    expect(longTitle.body.error.code).toBe('VALIDATION_ERROR');

    expect((await ChatModel.findById(chat._id))?.title).toBe('Original title');
  });

  it('prevents another user from updating a conversation title', async () => {
    const app = createApp();

    await register(app, 'owner@example.com');
    const otherToken = await register(app, 'other@example.com');

    const owner = await UserModel.findOne({ email: 'owner@example.com' });
    if (!owner) throw new Error('Owner not found');

    const chat = await ChatModel.create({
      userId: owner._id,
      title: 'Owner title',
    });

    const response = await request(app)
      .patch(`/api/conversation/${chat._id}/title`)
      .set('Authorization', `Bearer ${otherToken}`)
      .send({ title: 'Hacked title' });

    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe('CONVERSATION_NOT_FOUND');

    expect((await ChatModel.findById(chat._id))?.title).toBe('Owner title');
  });




});
