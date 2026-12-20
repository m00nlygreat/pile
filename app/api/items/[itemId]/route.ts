import { NextResponse } from "next/server";
import { deleteItem, getItemBoardId, isAdminRequest, isItemVisible, moveItemToChannel, setPinned, updateChecklist } from "@/lib/db";
import { broadcastBoardChanged } from "@/lib/realtime-state.cjs";
import { itemResponse } from "@/lib/item-response";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ itemId: string }> }) {
  const { itemId: rawItemId } = await params;
  return itemResponse(request, decodeURIComponent(rawItemId));
}

export async function PATCH(request: Request, { params }: { params: Promise<{ itemId: string }> }) {
  const { itemId } = await params;
  const body = (await request.json()) as { pinned?: boolean; destinationChannelId?: string; taskIndex?: number; checked?: boolean };
  const decodedItemId = decodeURIComponent(itemId);
  const admin = await isAdminRequest();
  if (Number.isInteger(body.taskIndex) && typeof body.checked === "boolean") {
    if (!isItemVisible(decodedItemId, admin)) {
      return NextResponse.json({ error: "게시물을 찾을 수 없습니다." }, { status: 404 });
    }
    const boardId = getItemBoardId(decodedItemId);
    const result = updateChecklist(decodedItemId, body.taskIndex as number, body.checked);
    if (!result.ok) {
      const status = result.reason === "not-found" ? 404 : 400;
      return NextResponse.json({ error: "체크리스트 항목을 찾을 수 없습니다." }, { status });
    }
    if (boardId) await broadcastBoardChanged(boardId);
    return NextResponse.json(result);
  }
  if (!admin) {
    return NextResponse.json({ error: "관리자 권한이 필요합니다." }, { status: 403 });
  }
  if (body.destinationChannelId) {
    const result = moveItemToChannel(decodedItemId, body.destinationChannelId.trim(), admin);
    if (!result.ok) {
      const message = result.reason === "same-channel"
        ? "현재 채널로는 이동할 수 없습니다."
        : result.reason === "channel-not-found"
          ? "대상 채널을 찾을 수 없습니다."
          : "게시물을 찾을 수 없습니다.";
      return NextResponse.json({ error: message }, { status: 400 });
    }
    return NextResponse.json(result);
  }
  setPinned(decodedItemId, Boolean(body.pinned));
  return NextResponse.json({ ok: true });
}

export async function DELETE(request: Request, { params }: { params: Promise<{ itemId: string }> }) {
  const { itemId } = await params;
  const url = new URL(request.url);
  const userId = url.searchParams.get("userId") || "";
  const admin = await isAdminRequest();
  const decodedItemId = decodeURIComponent(itemId);
  if (!isItemVisible(decodedItemId, admin)) {
    return NextResponse.json({ error: "게시물을 찾을 수 없습니다." }, { status: 404 });
  }
  const result = deleteItem(decodedItemId, userId, admin);
  if (!result.ok) return NextResponse.json({ error: "삭제 권한이 없습니다." }, { status: 403 });
  return NextResponse.json(result);
}
