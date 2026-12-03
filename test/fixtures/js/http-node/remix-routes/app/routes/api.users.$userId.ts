import type { ActionFunctionArgs, LoaderFunctionArgs } from '@remix-run/node';

export async function loader({ params }: LoaderFunctionArgs) {
  return Response.json({ id: params.userId });
}

export async function action({ request }: ActionFunctionArgs) {
  return Response.json(await request.json());
}
