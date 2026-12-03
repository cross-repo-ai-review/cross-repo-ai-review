import { gql, useQuery } from '@apollo/client';
import { PRODUCT_FIELDS } from './fragments';

export const PRODUCT = gql`
  query Product($id: ID!) {
    product(id: $id) {
      id
      name
    }
  }
`;

export const WITH_FRAGMENT = gql`
  query WithFragment {
    products {
      ...ProductFields
      price
    }
  }
  ${PRODUCT_FIELDS}
`;

export const FROM_CALL = gql('{ viewer { login } }');
export const notGraphql = `select * from users`;
