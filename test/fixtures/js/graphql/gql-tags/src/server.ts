import { gql } from 'graphql-tag';

export const typeDefs = gql`
  type Product {
    id: ID!
    name: String!
    price(currency: String = "EUR"): Float
  }

  type Query {
    product(id: ID!): Product
  }
`;
