import { expect, it, vi } from "vitest";
import { nextTaskFixture, seedTask } from "../test/next-task-fixture";
import { seededChoices } from "../test/seeded-choices";

it.each([29, 173])(
  "reconciles offline edits, confirmation and rollback (seed %i)",
  async (seed) => {
    const choose = seededChoices(seed);
    const fixture = await nextTaskFixture({ confirmDelayMs: null });
    const { client, replica, repository } = fixture;
    try {
      const confirmed = Array.from({ length: 3 }, (_, index) => {
        const id = `task-${index}`;
        const path = `Tasks/${id}.md`;
        const record = seedTask(replica, { title: id }, { id, path });
        return { id, path, title: id, nativeId: record.id };
      });
      await repository.initialize();
      const rows = async () =>
        (await repository.listSummaries({ status: "all" }))
          .map(({ id, path, title }) => ({ id, path, title }))
          .sort((left, right) => left.id.localeCompare(right.id));
      const expected = () =>
        confirmed.map(({ id, path, title }) => ({ id, path, title }));
      expect(await rows()).toEqual(expected());

      for (let step = 0; step < 8; step++) {
        const picked = choose(confirmed.length);
        const task = confirmed[picked]!;
        const peer = confirmed[(picked + 1) % confirmed.length]!;
        const reject = choose(2) === 0;
        const message = `seed=${seed} step=${step} id=${task.id} reject=${reject}`;
        const target = { kind: "task", id: task.id } as const;
        const title = `Offline edit ${step}`;
        replica.setOnline(false);
        await repository.update(task.id, { title });
        expect(repository.writeState(target), message).toBe("pending");
        expect(await rows(), message).toEqual(
          expected().map((row) =>
            row.id === task.id ? { ...row, title } : row,
          ),
        );
        const pending = await client.pendingWrites();
        expect(pending, message).toHaveLength(1);

        replica.setOnline(true);
        if (reject) {
          replica.reject(pending[0]!.receipt.mutation, {
            code: "conflict",
            reason: "revision",
            recovery: "refresh",
            message: "Original revision changed",
          });
          await vi.waitFor(() =>
            expect(repository.writeState(target), message).toBe("failed"),
          );
          expect(repository.writeRejection(target), message).toMatchObject({
            changedElsewhere: true,
          });
        } else {
          replica.confirmAll();
          task.title = title;
          await vi.waitFor(() =>
            expect(repository.writeState(target), message).toBeUndefined(),
          );
        }

        peer.path = `Moved/${step}.md`;
        peer.title = `Peer edit ${step}`;
        replica.renameElsewhere(peer.nativeId, peer.path);
        replica.editElsewhere(peer.nativeId, {
          frontmatter: { title: peer.title },
        });
        await vi.waitFor(async () =>
          expect(await rows(), message).toEqual(expected()),
        );
        expect((await repository.get(task.id))?.title, message).toBe(
          task.title,
        );
        if (reject) {
          repository.dismissWriteRejection(target);
          await vi.waitFor(() =>
            expect(repository.writeState(target), message).toBeUndefined(),
          );
        }
        expect(await client.pendingWrites(), message).toEqual([]);
      }
      await repository.refresh();
      expect(await rows(), `after refresh seed=${seed}`).toEqual(expected());
    } finally {
      fixture.close();
    }
  },
);

it("keeps repeated desired completion and reopen requests idempotent across leap day", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2024-03-01T00:05:00Z"));
  const fixture = await nextTaskFixture();
  const { replica, repository, client } = fixture;
  try {
    const id = "leap-day-series";
    const date = "2024-02-29";
    seedTask(
      replica,
      {
        title: "Daily check",
        scheduled: date,
        recurrence: "DTSTART:20240229;FREQ=DAILY",
      },
      { id, now: "2024-02-28T00:00:00Z" },
    );
    await repository.initialize();
    const submit = vi.spyOn(client, "submit");
    for (const completed of [true, false, true]) {
      const updated = await repository.toggle(id, date, completed);
      expect(updated.completeInstances).toEqual(completed ? [date] : []);
      await vi.waitFor(async () =>
        expect(await client.pendingWrites()).toEqual([]),
      );
      const submissions = submit.mock.calls.length;
      expect(await repository.toggle(id, date, completed)).toMatchObject({
        completeInstances: updated.completeInstances,
        revision: updated.revision,
        scheduled: updated.scheduled,
      });
      expect(submit).toHaveBeenCalledTimes(submissions);
    }
  } finally {
    fixture.close();
    vi.useRealTimers();
  }
});
