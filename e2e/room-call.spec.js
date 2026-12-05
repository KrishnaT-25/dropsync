import { expect, test } from "@playwright/test";

test("room members can call, expand video, keep sharing, and end without losing the room", async ({ browser, request }) => {
  const createdResponse = await request.post("http://localhost:3001/api/rooms", {
    data: { name: "Browser call test", durationMinutes: 5 },
  });
  expect(createdResponse.ok()).toBeTruthy();
  const created = await createdResponse.json();
  const code = created.room.code;
  const joinedResponse = await request.post(`http://localhost:3001/api/rooms/${code}/join`, {
    data: { displayName: "Guest" },
  });
  expect(joinedResponse.ok()).toBeTruthy();
  const guest = await joinedResponse.json();

  const hostContext = await browser.newContext({ permissions: ["camera", "microphone"] });
  const guestContext = await browser.newContext({ permissions: ["camera", "microphone"] });
  await hostContext.addInitScript(({ roomCode, participantId, accessToken, recoveryKey }) => {
    localStorage.setItem("dropsync-room-grants", JSON.stringify({
      [roomCode]: { participantId, accessToken, recoveryKey },
    }));
  }, { roomCode: code, participantId: created.participantId, accessToken: created.accessToken, recoveryKey: created.recoveryKey });
  await guestContext.addInitScript(({ roomCode, participantId, accessToken }) => {
    localStorage.setItem("dropsync-room-grants", JSON.stringify({
      [roomCode]: { participantId, accessToken },
    }));
  }, { roomCode: code, participantId: guest.participantId, accessToken: guest.accessToken });

  const host = await hostContext.newPage();
  const other = await guestContext.newPage();
  try {
    await Promise.all([host.goto(`/room/${code}`), other.goto(`/room/${code}`)]);
    await expect(host.getByRole("heading", { name: "Chat" })).toBeVisible();
    await expect(other.getByRole("heading", { name: "Chat" })).toBeVisible();

    await host.getByRole("button", { name: "Start or open room video call" }).click();
    await expect(host).toHaveURL(new RegExp(`/room/${code}$`));
    await expect(other.getByRole("button", { name: "Join call" })).toBeVisible();
    await other.getByRole("textbox", { name: "Message to room" }).fill("Sharing before joining video");
    await other.getByRole("button", { name: "Send message" }).click();
    await expect(host.getByText("Sharing before joining video")).toBeVisible();
    await other.getByRole("button", { name: "Join call" }).click();
    await expect(host.getByRole("button", { name: "Expand Guest video" })).toBeVisible();
    await expect.poll(async () => host.locator('video[aria-label="Guest video"]').evaluate(
      (video) => Boolean(video.srcObject?.getTracks().length),
    ), { timeout: 20000 }).toBe(true);
    await host.getByRole("button", { name: "Mute microphone" }).click();
    await expect(other.getByText("Host · muted")).toBeVisible();
    await host.getByRole("button", { name: "Unmute microphone" }).click();
    await host.getByRole("button", { name: "Turn camera off" }).click();
    await expect(other.locator('video[aria-label="Host video"]')).toBeHidden();
    await host.getByRole("button", { name: "Turn camera on" }).click();

    await host.getByRole("button", { name: "Expand Guest video" }).click();
    await expect(host.getByRole("button", { name: "Collapse Guest video" })).toBeVisible();
    await host.getByRole("textbox", { name: "Message to room" }).fill("Still sharing during the call");
    await host.getByRole("button", { name: "Send message" }).click();
    await expect(other.getByText("Still sharing during the call")).toBeVisible();

    await host.getByRole("button", { name: "Files", exact: true }).click();
    await expect(host.getByRole("heading", { name: "Files" })).toBeVisible();
    await expect(host.getByRole("button", { name: "Collapse Guest video" })).toBeVisible();
    await host.getByRole("button", { name: "Chat", exact: true }).click();
    await expect(host.getByText("Still sharing during the call")).toBeVisible();
    await other.getByRole("button", { name: "Leave call" }).click();
    await expect(other.getByRole("button", { name: "Join call" })).toBeVisible();
    await other.getByRole("textbox", { name: "Message to room" }).fill("Room works after leaving video");
    await other.getByRole("button", { name: "Send message" }).click();
    await expect(host.getByText("Room works after leaving video")).toBeVisible();
    await other.getByRole("button", { name: "Join call" }).click();
    await expect(host.getByRole("button", { name: "Expand Guest video" })).toBeVisible();

    await host.setViewportSize({ width: 390, height: 844 });
    await host.getByRole("textbox", { name: "Message to room" }).scrollIntoViewIfNeeded();
    await expect(host.getByRole("textbox", { name: "Message to room" })).toBeInViewport();
    await host.getByRole("button", { name: "End call for everyone" }).click();
    await expect(host.getByRole("heading", { name: "Chat" })).toBeVisible();
    await expect(other.getByRole("button", { name: "Start call" })).toBeVisible();
    await host.reload();
    await expect(host.getByText("Still sharing during the call")).toBeVisible();
    await expect(host).toHaveURL(new RegExp(`/room/${code}$`));
  } finally {
    await hostContext.close();
    await guestContext.close();
  }
});
