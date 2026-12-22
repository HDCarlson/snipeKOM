// Single-table key/value store: DynamoDB on AWS, a JSON file (or memory) locally.
// Items: { pk, sk, ...data, ttl? (epoch seconds) }. Expired items are hidden on read.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';

export const DAY = 86400;
export const nowSec = () => Math.floor(Date.now() / 1000);
const alive = (item) => item && !(item.ttl && item.ttl < nowSec());

export class MemoryStore {
  constructor(file = null) {
    this.file = file;
    this.items = new Map();
    if (file && existsSync(file)) {
      for (const item of JSON.parse(readFileSync(file, 'utf8'))) this.items.set(this.key(item.pk, item.sk), item);
    }
  }
  key(pk, sk) { return `${pk}\u0000${sk}`; }
  persist() {
    if (!this.file) return;
    mkdirSync(path.dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify([...this.items.values()].filter(alive)));
  }
  async get(pk, sk) {
    const item = this.items.get(this.key(pk, sk));
    return alive(item) ? structuredClone(item) : null;
  }
  async put(item) {
    this.items.set(this.key(item.pk, item.sk), structuredClone(item));
    this.persist();
  }
  async query(pk, skPrefix = '') {
    return [...this.items.values()]
      .filter((i) => i.pk === pk && i.sk.startsWith(skPrefix) && alive(i))
      .sort((a, b) => (a.sk < b.sk ? -1 : 1))
      .map((i) => structuredClone(i));
  }
  async delete(pk, sk) {
    this.items.delete(this.key(pk, sk));
    this.persist();
  }
  async deleteAll(pk) {
    for (const [k, i] of this.items) if (i.pk === pk) this.items.delete(k);
    this.persist();
  }
}

export class DynamoStore {
  constructor(table, lib) {
    this.table = table;
    this.lib = lib;
    this.doc = lib.DynamoDBDocumentClient.from(new lib.DynamoDBClient({}), {
      marshallOptions: { removeUndefinedValues: true },
    });
  }
  async get(pk, sk) {
    const out = await this.doc.send(new this.lib.GetCommand({ TableName: this.table, Key: { pk, sk } }));
    return alive(out.Item) ? out.Item : null;
  }
  async put(item) {
    await this.doc.send(new this.lib.PutCommand({ TableName: this.table, Item: item }));
  }
  async query(pk, skPrefix = '') {
    const items = [];
    let ExclusiveStartKey;
    do {
      const out = await this.doc.send(new this.lib.QueryCommand({
        TableName: this.table,
        KeyConditionExpression: skPrefix ? 'pk = :pk AND begins_with(sk, :p)' : 'pk = :pk',
        ExpressionAttributeValues: skPrefix ? { ':pk': pk, ':p': skPrefix } : { ':pk': pk },
        ExclusiveStartKey,
      }));
      items.push(...out.Items.filter(alive));
      ExclusiveStartKey = out.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return items;
  }
  async delete(pk, sk) {
    await this.doc.send(new this.lib.DeleteCommand({ TableName: this.table, Key: { pk, sk } }));
  }
  async deleteAll(pk) {
    const all = await this.queryKeys(pk);
    for (let i = 0; i < all.length; i += 25) {
      const RequestItems = { [this.table]: all.slice(i, i + 25).map((Key) => ({ DeleteRequest: { Key } })) };
      await this.doc.send(new this.lib.BatchWriteCommand({ RequestItems }));
    }
  }
  async queryKeys(pk) {
    const keys = [];
    let ExclusiveStartKey;
    do {
      const out = await this.doc.send(new this.lib.QueryCommand({
        TableName: this.table, KeyConditionExpression: 'pk = :pk',
        ExpressionAttributeValues: { ':pk': pk }, ProjectionExpression: 'pk, sk', ExclusiveStartKey,
      }));
      keys.push(...out.Items);
      ExclusiveStartKey = out.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return keys;
  }
}

let shared;
export async function getDb() {
  if (shared) return shared;
  if (process.env.TABLE_NAME) {
    const [ddb, lib] = await Promise.all([import('@aws-sdk/client-dynamodb'), import('@aws-sdk/lib-dynamodb')]);
    shared = new DynamoStore(process.env.TABLE_NAME, { ...ddb, ...lib });
  } else {
    shared = new MemoryStore(process.env.DATA_FILE || null);
  }
  return shared;
}
