import { createApi, fetchBaseQuery } from '@reduxjs/toolkit/query/react';

export const api = createApi({
  reducerPath: 'api',
  baseQuery: fetchBaseQuery({ baseUrl: '/api' }),
  endpoints: (build) => ({
    getProducts: build.query<Product[], void>({ query: () => '/products' }),
    getProduct: build.query<Product, string>({ query: (id) => `/products/${id}` }),
    addProduct: build.mutation<Product, NewProduct>({
      query: (body) => ({ url: '/products', method: 'POST', body }),
    }),
    updateProduct: build.mutation<Product, { id: string }>({
      query: ({ id, ...patch }) => ({ url: `/products/${id}`, method: 'PATCH', body: patch }),
    }),
  }),
});
