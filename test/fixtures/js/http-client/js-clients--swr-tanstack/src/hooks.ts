import useSWR from 'swr';
import { useMutation, useQuery } from '@tanstack/react-query';

export function useProfile() {
  return useSWR('/api/profile', fetcher);
}

export function useInvoice(id: string) {
  return useSWR([`/api/invoices/${id}`, id], fetcher);
}

export function useStats() {
  return useQuery({
    queryKey: ['stats'],
    queryFn: () => fetch('/api/stats').then((r) => r.json()),
  });
}

export function usePay() {
  return useMutation({
    mutationFn: (id: string) =>
      fetch(`/api/invoices/${id}/pay`, { method: 'POST' }).then((r) => r.json()),
  });
}
