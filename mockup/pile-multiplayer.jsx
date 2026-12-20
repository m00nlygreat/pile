// pile-multiplayer.jsx — 숫자형 온라인 인원 배지 목업

function usePresenceMock() {
  return {
    onlineCount: 3,
    status: "live",
  };
}

Object.assign(window, { usePresenceMock });
