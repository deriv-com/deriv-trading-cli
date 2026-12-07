import { Argument, Option, type Command } from "commander";
import { secretReply, withSession } from "./account-session.js";
import { signedIn, signedInAccount, type GlobalOptions } from "./accounts.js";
import { checkRestBody, checkRestRequest, checkWsPayload, loadSchemas } from "./api-schemas.js";
import type { CommandDeps } from "./command-deps.js";
import { gatewayData, gatewayPublic, heldSecrets } from "./gateway.js";
import { readPayload } from "./payload.js";
import { streamWriter, writeData, type Row } from "./output.js";
import { holdsSecret, isRow, request, subscribe, toRow, toRows, unreadableReply, type OnStreamReply, type Reply } from "./public-api.js";
import { isRawNumber, type JsonValue } from "./raw-json.js";

const WS_EXAMPLES = `
Examples:
  deriv api ws '{"time":1}'
  deriv api ws '{"ticks":"R_100","subscribe":1}'
  deriv api ws @proposal.json
  echo '{"time":1}' | deriv api ws -
`;

const REST_EXAMPLES = `
Examples:
  deriv api rest GET /trading/v1/options/accounts

Run \`deriv schema\` to see the allowed requests.
`;

export function addApiCommand(program: Command, { io, format, context }: CommandDeps): void {
  const { auth, timeoutMs } = context;
  const api = program.command("api").description("Send one call on the confirmed endpoint list to the Deriv API, checked against its schema first.");

  const ws = api
    .command("ws")
    .description("Send a JSON payload on the Deriv API WebSocket: public calls need no sign-in.")
    .argument(
      "<payload>",
      `JSON payload with one call, such as '{"time":1}', or - to read it from stdin, or @<file> to read it from a file. Add "subscribe": 1 to stream until you press Ctrl+C.`,
    )
    .addOption(new Option("--yes").hideHelp())
    .action(async (value: string, _options: object, command: Command) => {
      const text = await readPayload(value, auth, {
        unreadable: "Can't read the payload file.",
        terminal: "Pipe the payload into the command when you use -.",
      });
      const { entry, payload } = checkWsPayload(loadSchemas(context.schemasDir), text);
      const { subscribe: subscribeField, ...rest } = payload;
      const streaming = isRawNumber(subscribeField) && Number(subscribeField.rawJSON) === 1;
      const message = streaming ? rest : payload;

      if (entry.socket === "public") {
        if (!streaming) {
          writeData(replyData(await request(context, message)), format, io.stdout, io.stderr);
          return;
        }
        await stream(
          (onReply) => subscribe(context, message, onReply),
          (row) => row,
        );
        return;
      }

      const requested = command.optsWithGlobals<GlobalOptions>().account;
      const { credential, account } = await signedInAccount(auth, io.stderr, timeoutMs, requested);
      await withSession(context, credential, account, io.stderr, async (session) => {
        const shown = (row: Row) => {
          const record: Row = {
            ...(!Object.hasOwn(row, "account_id") && { account_id: account.id }),
            ...(!Object.hasOwn(row, "account_type") && { account_type: account.type }),
            ...row,
          };
          if (session.reveals(JSON.stringify(record))) throw secretReply();
          return record;
        };
        if (!streaming) {
          const data = replyData(await session.request(message));
          writeData(Array.isArray(data) ? data.map(shown) : shown(data), format, io.stdout, io.stderr);
          return;
        }
        await stream((onReply) => session.subscribe(message, onReply), shown);
      });
    });

  const rest = api
    .command("rest")
    .description("Send a request to the Deriv API gateway.")
    .addArgument(new Argument("<method>", "HTTP method.").choices(["GET", "POST"]))
    .argument("<path>", "Path, such as /trading/v1/options/accounts.")
    .option("--body <json>", "JSON body for a POST request, or - to read it from stdin, or @<file> to read it from a file.")
    .addOption(new Option("--yes").hideHelp())
    .action(async (method: "GET" | "POST", path: string, options: { body?: string }) => {
      const schemas = loadSchemas(context.schemasDir);
      const entry = checkRestRequest(schemas, method, path, options.body !== undefined);
      const body =
        options.body === undefined
          ? undefined
          : checkRestBody(
              schemas,
              entry,
              await readPayload(options.body, auth, {
                unreadable: "Can't read the --body file.",
                terminal: "Pipe the body into the command when you use --body -.",
              }),
            );
      if (entry.sign_in === false) {
        writeData(await gatewayPublic(auth, { path, timeoutMs }), format, io.stdout);
        return;
      }
      const credential = await signedIn(auth, io.stderr);
      const data = await gatewayData(auth, credential, { method, path, timeoutMs, stderr: io.stderr, ...(body !== undefined && { body }) });
      const rows = data === undefined ? {} : Array.isArray(data) ? toRows(data) : toRow(data);
      if (holdsSecret(JSON.stringify(rows), heldSecrets(credential))) throw secretReply();
      writeData(rows, format, io.stdout, io.stderr);
    });

  if (format === "table") {
    ws.addHelpText("after", WS_EXAMPLES);
    rest.addHelpText("after", REST_EXAMPLES);
  }

  /** Writes each streamed reply as one record until the user interrupts or a reply has no `subscription`. */
  async function stream(start: (onReply: OnStreamReply) => Promise<void>, shown: (row: Row) => Row): Promise<void> {
    const write = streamWriter(io, format);
    try {
      await start((reply) => {
        write(shown(streamRow(reply)));
        return reply.subscription === undefined;
      });
    } finally {
      write.end();
    }
  }
}

/** The reply's field named by `msg_type`, or fails when there is none. */
function replyValue(reply: Reply): { type: string; value: JsonValue } {
  const type = reply.msg_type;
  const value = typeof type === "string" && Object.hasOwn(reply, type) ? reply[type] : undefined;
  if (typeof type !== "string" || value === undefined) throw unreadableReply();
  return { type, value };
}

function isRows(value: JsonValue | undefined): value is Row[] {
  return Array.isArray(value) && value.every(isRow);
}

/** A one-shot reply as rows: a list of records, a record whose one field is such a list, a record, or `{ <msg_type>: value }`. */
function replyData(reply: Reply): Row | Row[] {
  const { type, value } = replyValue(reply);
  if (isRows(value)) return value;
  if (!isRow(value)) return { [type]: value };
  const fields = Object.values(value);
  const [only] = fields;
  return fields.length === 1 && isRows(only) ? only : value;
}

/** A streamed reply as one record: its `msg_type` field when that is a record, else `{ <msg_type>: value }`. */
function streamRow(reply: Reply): Row {
  const { type, value } = replyValue(reply);
  return isRow(value) ? value : { [type]: value };
}
