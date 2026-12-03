from rest_framework import generics, mixins, viewsets
from rest_framework.decorators import action, api_view
from rest_framework.response import Response
from rest_framework.views import APIView


class CustomerViewSet(viewsets.ModelViewSet):
    queryset = None

    @action(detail=True, methods=["post"])
    def deactivate(self, request, pk=None):
        return Response({})

    @action(detail=False, url_path="recent")
    def recent_customers(self, request):
        return Response([])


class InvoiceViewSet(viewsets.ReadOnlyModelViewSet):
    lookup_field = "number"


class NoteViewSet(mixins.CreateModelMixin, mixins.DestroyModelMixin, viewsets.GenericViewSet):
    pass


@api_view(["GET", "POST"])
def ping(request):
    return Response({})


class StatsView(generics.ListAPIView):
    pass


class ExportView(APIView):
    def get(self, request, export_id):
        return Response({})

    def delete(self, request, export_id):
        return Response(status=204)
