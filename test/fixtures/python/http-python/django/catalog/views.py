from django.http import JsonResponse
from django.views import View
from django.views.generic import DetailView
from django.views.decorators.http import require_POST, require_http_methods


class ProductList(View):
    def get(self, request):
        return JsonResponse([], safe=False)

    def post(self, request):
        return JsonResponse({}, status=201)


class ProductDetail(DetailView):
    model = None


class Reviewed(View):
    def delete(self, request, slug):
        return JsonResponse({})


class ReviewView(Reviewed):
    def get(self, request, slug):
        return JsonResponse([], safe=False)


@require_POST
def cancel_order(request, order_id):
    return JsonResponse({"cancelled": True})


@require_http_methods(["GET", "HEAD"])
def search(request):
    return JsonResponse([], safe=False)


def health(request):
    return JsonResponse({"ok": True})


def legacy(request, year=None):
    return JsonResponse({})
