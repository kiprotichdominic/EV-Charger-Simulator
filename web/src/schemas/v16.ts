// One chunk per OCPP version, so a page using 1.6 never downloads the 2.x schemas.
export default import.meta.glob<object>("./v16/*.json", { eager: true, import: "default" });
