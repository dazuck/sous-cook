import { handleGoogleDocsCallback } from "@/lib/kitchens/google-docs-oauth";

export async function GET(request: Request): Promise<Response> {
  return handleGoogleDocsCallback(request);
}
