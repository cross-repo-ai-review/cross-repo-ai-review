import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';

@Injectable({ providedIn: 'root' })
export class OrdersService {
  private readonly http = inject(HttpClient);

  list() {
    return this.http.get<Order[]>('/api/orders');
  }

  one(id: string) {
    return this.http.get<Order>(`/api/orders/${id}`);
  }

  create(order: NewOrder) {
    return this.http.post<Order>('/api/orders', { customerId: order.customerId, lines: order.lines });
  }

  cancel(id: string) {
    return this.http.request('DELETE', `/api/orders/${id}`);
  }
}
