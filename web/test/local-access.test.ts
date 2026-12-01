import { describe, expect, it } from "vitest";
import { addressSpace } from "../src/local-access";

const PAGES = "kiprotichdominic.github.io";

describe("addressSpace", () => {
  it("asks for loopback access from a public page to this machine", () => {
    for (const url of ["ws://localhost:8000/ocpp", "ws://127.0.0.1:8000/ocpp", "wss://[::1]:9000/ocpp", "ws://ccms.localhost/ocpp"]) {
      expect(addressSpace(url, PAGES)).toBe("loopback");
    }
  });

  it("asks for local access from a public page to the local network", () => {
    for (const url of ["ws://192.168.1.20:8000/ocpp", "ws://10.0.0.5/ocpp", "ws://172.20.0.2/ocpp", "ws://csms.local/ocpp"]) {
      expect(addressSpace(url, PAGES)).toBe("local");
    }
  });

  it("needs nothing for a public backend, or from a page on this machine", () => {
    expect(addressSpace("wss://csms.example.com/ocpp", PAGES)).toBeNull();
    expect(addressSpace("ws://172.32.0.1/ocpp", PAGES)).toBeNull(); // outside 172.16/12
    expect(addressSpace("ws://localhost:8000/ocpp", "localhost")).toBeNull();
    expect(addressSpace("ws://192.168.1.20/ocpp", "127.0.0.1")).toBeNull();
    expect(addressSpace("ws://192.168.1.20/ocpp", "192.168.1.5")).toBeNull();
    expect(addressSpace("not a url", PAGES)).toBeNull();
  });

  it("asks for loopback from a page on the local network", () => {
    expect(addressSpace("ws://127.0.0.1:8000/ocpp", "192.168.1.5")).toBe("loopback");
  });
});
