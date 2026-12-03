from celery import Celery, shared_task

from billing.tasks import charge
from reports import build

app = Celery("app")


@app.task
def resize(image_id):
    ...


@shared_task(name="mail.send")
def send(to):
    ...


def go(client):
    charge.delay(1)
    build.apply_async(args=[2])
    app.send_task("legacy.cleanup")
    resize.delay(3)
