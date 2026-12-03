from django.contrib import admin
from django.urls import include, path, re_path

from catalog import views as catalog_views

urlpatterns = [
    path("admin/", admin.site.urls),
    path("api/", include("catalog.urls")),
    re_path(r"^health/$", catalog_views.health),
    re_path(r"^legacy/(?P<year>[0-9]{4})/$", catalog_views.legacy),
    re_path(r"^files/.*\.csv$", catalog_views.legacy),
]
