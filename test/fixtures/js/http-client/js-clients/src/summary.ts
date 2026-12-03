import axios from 'axios';

export async function loadSummary(id: string) {
  const res = await fetch(`/api/products/${id}/summary`);
  return res.json();
}

export const loadName = async (id: string) => {
  const { data } = await axios.get(`/api/products/${id}/summary`);
  return data.name;
};
