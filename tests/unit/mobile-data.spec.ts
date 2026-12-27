// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useMobileData } from "@/mobile/useMobileData";

const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(),
  saveSettings: vi.fn(),
  download: vi.fn(),
}));
vi.mock("@/shared/api/sync", () => ({
  syncApi: {
    getSettings: mocks.getSettings,
    saveSettings: mocks.saveSettings,
    download: mocks.download,
  },
}));

beforeEach(() => vi.resetAllMocks());

describe("mobile sync data", () => {
  it("falls back to WebDAV for an unsupported protocol and stops on a conflict", async () => {
    mocks.getSettings.mockResolvedValue({
      protocol: "ftp",
      webdav: {
        serverUrl: "https://example.com",
        remotePath: "/data",
        username: "user",
        password: "pass",
      },
      ftp: {},
      sftp: {},
    });
    mocks.download.mockResolvedValue({
      status: "conflict",
      localGeneratedAt: 1,
      remoteGeneratedAt: 2,
      remoteRevision: "rev",
    });
    const data = useMobileData();
    await data.loadSettings();
    expect(await data.download()).toBe(false);
    expect(mocks.saveSettings).toHaveBeenCalledWith(
      expect.objectContaining({ protocol: "webdav" }),
    );
    expect(mocks.download).toHaveBeenCalledTimes(1);
    expect(data.error.value).toContain("停止下载");
  });

  it("loads a saved SFTP selection and uses it for conflict-protected downloads", async () => {
    const settings = { protocol: "sftp", sftp: { host: "nas.example.com" } };
    mocks.getSettings.mockResolvedValue(settings);
    mocks.download.mockResolvedValue({ status: "conflict" });
    const data = useMobileData();
    await data.loadSettings();
    expect(data.settings.value?.protocol).toBe("sftp");
    expect(await data.download()).toBe(false);
    expect(mocks.saveSettings).toHaveBeenCalledWith(settings);
    expect(mocks.download.mock.calls).toEqual([[settings]]);
    expect(data.error.value).toContain("停止下载");
  });
});
