import { Kafka } from 'kafkajs';

const kafka = new Kafka({ brokers: [] });
const producer = kafka.producer();
const consumer = kafka.consumer({ groupId: 'billing' });
const ORDERS = 'orders.created';

export async function publish(id: string, total: number) {
  await producer.send({ topic: ORDERS, messages: [{ key: id, value: JSON.stringify({ id, total, currency: 'EUR' }) }] });
  await producer.send({ topic: process.env.AUDIT_TOPIC, messages: [] });
}

export async function listen() {
  await consumer.subscribe({ topic: 'payments.settled', fromBeginning: true });
  await consumer.subscribe({ topics: ['users.created', 'users.deleted'] });
  await producer.send({ topic: dynamicTopic(), messages: [] });
}
