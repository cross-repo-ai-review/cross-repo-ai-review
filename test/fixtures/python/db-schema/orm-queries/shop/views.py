from django.db.models import F, Q

from .models import Author, Book


def cheap():
    return Book.objects.filter(price__lt=10, author__name__icontains="x").order_by("-title")


def add():
    return Book.objects.create(title="a", price=1)


def rename():
    return Book.objects.filter(pk=1).update(title="b")


def remove():
    return Book.objects.filter(title="a").delete()


def search(term):
    return Author.objects.filter(Q(name=term) | ~Q(email=term)).values("name", "email")


def save_one():
    Author(name="n", email="e").save()


def stock():
    return Book.objects.bulk_create([Book(title="x", price=2), Book(title="y", price=3)])


def not_a_model():
    return Thing.objects.filter(a=1)
