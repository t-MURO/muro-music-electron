import { parentPort, workerData } from "node:worker_threads";
import { writeLibraryBackup } from "./dataArchive.mjs";

parentPort.postMessage(await writeLibraryBackup(workerData));
