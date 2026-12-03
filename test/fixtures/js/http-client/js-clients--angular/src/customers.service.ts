import { HttpClient } from '@angular/common/http';
import { Injectable } from '@angular/core';

@Injectable()
export class CustomersService {
  constructor(private http: HttpClient) {}

  rename(id: string, name: string) {
    return this.http.put(`/api/customers/${id}`, { name });
  }

  remove(id: string) {
    return this.http.delete(`/api/customers/${id}`);
  }
}
