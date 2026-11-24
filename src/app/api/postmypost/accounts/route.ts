import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { getUserSettings } from "@/app/actions";

export async function GET() {
  try {
    const session = await auth();
    if (!session?.user) {
      return new NextResponse("Unauthorized", { status: 401 });
    }

    const settings = await getUserSettings();
    if (!settings) {
      console.warn('postmypost_accounts_route', { stage: 'settings', httpStatus: 503 });
      return NextResponse.json({ code: 'ACCOUNTS_SETTINGS_UNAVAILABLE' }, { status: 503 });
    }
    const token = settings?.POSTMYPOST_TOKEN;
    const projectId = settings?.POSTMYPOST_PROJECT_ID;

    if (!token || !projectId) {
      return new NextResponse(
        "PostMyPost Token or Project ID not configured in settings",
        { status: 400 }
      );
    }

    const res = await fetch(`https://api.postmypost.io/v4.1/accounts?project_id=${encodeURIComponent(projectId)}`, {
      method: 'GET',
      redirect: 'error',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Accept': 'application/json',
      }
    });

    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      console.warn('postmypost_accounts_provider', { operation: 'accounts', httpStatus: res.status });
      return NextResponse.json({ code: 'ACCOUNTS_PROVIDER_UNAVAILABLE' }, { status: 502 });
    }

    const data = await res.json();
    return NextResponse.json(data);
  } catch {
    console.warn('postmypost_accounts_route', { stage: 'request', httpStatus: 500 });
    return new NextResponse("Internal Server Error", { status: 500 });
  }
}
