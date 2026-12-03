import amqp from 'amqplib';
import { Queue, Worker } from 'bullmq';
import { PublishCommand } from '@aws-sdk/client-sns';
import { SendMessageCommand, ReceiveMessageCommand } from '@aws-sdk/client-sqs';
import { connect } from 'nats';

const emails = new Queue('emails');
export const send = () => emails.add('welcome', { to: 'x', template: 'w' });
new Worker('thumbnails', async () => {});

export async function rabbit(channel: amqp.Channel) {
  channel.sendToQueue('invoices', Buffer.from('x'));
  channel.publish('', 'direct-key', Buffer.from('x'));
  channel.publish('events', 'created', Buffer.from('x'));
  channel.consume('refunds', () => {});
}

export const sns = new PublishCommand({ TopicArn: 'arn:aws:sns:eu-west-1:123456789012:alerts', Message: JSON.stringify({ level: 1 }) });
export const sqsOut = new SendMessageCommand({ QueueUrl: 'https://sqs.eu-west-1.amazonaws.com/123456789012/jobs', MessageBody: 'x' });
export const sqsIn = new ReceiveMessageCommand({ QueueUrl: process.env.RESULTS_QUEUE_URL });

export async function nats() {
  const nc = await connect();
  nc.publish('pricing.updated', 'x');
  nc.subscribe('inventory.low');
}
