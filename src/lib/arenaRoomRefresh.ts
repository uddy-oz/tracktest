export type ArenaRoomRefreshSource = "manual" | "poll" | "realtime" | "online" | "visible";

type Refresh = { source: ArenaRoomRefreshSource; showMessage: boolean };

export function isLiveArenaRoom(status: string | undefined) {
  return status === "waiting" || status === "starting" || status === "active";
}

export function hasLiveArenaMembership(
  players: readonly { userId: string; leftAt: string | null; resultStatus: string }[],
  userId: string,
) {
  return players.some(({ userId: memberId, leftAt, resultStatus }) =>
    memberId === userId && !leftAt && !["left", "cancelled", "forfeit"].includes(resultStatus)
  );
}

export function createArenaRoomRefreshQueue(read: (request: Refresh) => Promise<void>) {
  let active: Promise<void> | undefined;
  let next: Refresh | undefined;
  let closed = false;

  return {
    request(request: Refresh) {
      if (closed) return Promise.resolve();
      if (active) {
        if (request.source !== "poll") {
          next = { ...request, showMessage: request.showMessage || Boolean(next?.showMessage) };
        }
        return active;
      }

      active = Promise.resolve().then(async () => {
        try {
          let current: Refresh | undefined = request;
          while (current && !closed) {
            await read(current);
            current = next;
            next = undefined;
          }
        } finally {
          active = undefined;
          next = undefined;
        }
      });
      return active;
    },
    close() {
      closed = true;
      next = undefined;
    },
  };
}
