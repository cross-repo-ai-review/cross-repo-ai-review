from django.urls import include, path
from rest_framework import routers
from rest_framework_simplejwt.views import TokenObtainPairView

from . import views

router = routers.DefaultRouter()
router.register(r"customers", views.CustomerViewSet)
router.register(r"invoices", views.InvoiceViewSet, basename="invoice")
router.register(r"notes", views.NoteViewSet)

urlpatterns = [
    path("v1/", include(router.urls)),
    path("v1/token/", TokenObtainPairView.as_view()),
    path("v1/ping/", views.ping),
    path("v1/stats/", views.StatsView.as_view()),
    path("v1/exports/<int:export_id>/", views.ExportView.as_view()),
]
