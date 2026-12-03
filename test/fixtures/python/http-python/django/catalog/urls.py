from django.urls import path
from django.views.decorators.csrf import csrf_exempt

from . import views
from .views import ProductList

urlpatterns = [
    path("products/", ProductList.as_view(), name="product-list"),
    path("products/<int:pk>/", views.ProductDetail.as_view(), name="product-detail"),
    path("products/<slug:slug>/reviews/", csrf_exempt(views.ReviewView.as_view())),
    path("orders/<uuid:order_id>/cancel/", views.cancel_order),
    path("search/", views.search),
]
