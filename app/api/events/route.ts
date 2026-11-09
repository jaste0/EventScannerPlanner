import { NextResponse } from "next/server";
const disabled = () => NextResponse.json({ error: "Calendar events are intentionally stored only in this browser." }, { status: 410 });

export const GET = disabled;
export const POST = disabled;
export const DELETE = disabled;
