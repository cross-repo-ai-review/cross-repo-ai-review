import { api } from './api';

export const reviewsApi = api.injectEndpoints({
  endpoints: (build) => ({
    reviews: build.query<Review[], string>({ query: (productId) => `/products/${productId}/reviews` }),
  }),
});
