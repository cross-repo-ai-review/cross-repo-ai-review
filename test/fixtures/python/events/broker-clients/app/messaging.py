import json
import os

import boto3
import pika
import redis
from kafka import KafkaConsumer, KafkaProducer

producer = KafkaProducer()
consumer = KafkaConsumer("payments.settled", "users.created", bootstrap_servers="x")
sqs = boto3.client("sqs")
sns = boto3.client("sns")
r = redis.Redis()


def emit(order_id, total):
    producer.send("orders.created", value=json.dumps({"id": order_id, "total": total}).encode())
    producer.send(os.environ["AUDIT_TOPIC"], b"x")
    sns.publish(TopicArn="arn:aws:sns:eu-west-1:123456789012:alerts", Message=json.dumps({"level": 1}))
    sqs.send_message(QueueUrl="https://sqs.eu-west-1.amazonaws.com/123456789012/jobs", MessageBody="x")
    r.publish("cache.flush", "now")


def listen(channel, pubsub):
    channel.basic_publish(exchange="", routing_key="invoices", body=b"x")
    channel.basic_publish(exchange="events", routing_key="created", body=b"x")
    channel.basic_consume(queue="refunds", on_message_callback=print)
    sqs.receive_message(QueueUrl=os.environ["RESULTS_QUEUE_URL"])
    pubsub.subscribe("inventory.low", "pricing.updated")
