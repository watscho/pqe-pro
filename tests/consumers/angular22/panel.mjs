import "@angular/compiler";
import { Component, inject, InjectionToken, signal } from "@angular/core";
import { injectOwnedQuery, injectPqeClient, injectQuerySignal } from "@pqe-pro/angular";
import { contract } from "../fixture.mjs";

export const initialSnapshotToken = new InjectionToken("PQE consumer snapshot");
export const observed = { opens: 0, closes: 0, aborts: 0, hold: false, store: null, client: null };

class Subscription {
  snapshot = injectQuerySignal(inject(Panel).query.store);
}
Component({
  selector: "pqe-test-subscription",
  template:
    '<small id="subscription" [attr.data-generation]="snapshot().generation">{{snapshot().status}}</small>',
})(Subscription);

export class Panel {
  showSubscriber = signal(true);
  client = injectPqeClient();
  initial = inject(initialSnapshotToken);
  query = injectOwnedQuery(() =>
    this.client.createStore({
      contract,
      groups: ["owner"],
      initialSnapshot: this.initial,
      clientBudgetMs: 3000,
      previousData: true,
    }),
  );
  constructor() {
    observed.client = this.client;
    observed.store = this.query.store;
  }
  refresh() {
    void this.query.store.run({ size: 1 }).settled;
  }
}
Component({
  selector: "pqe-test-app",
  imports: [Subscription],
  template: `
    <main>
      <p id="status" [attr.data-generation]="query.snapshot().generation">{{query.snapshot().status}}</p>
      @let snapshot = query.snapshot();
      @let initial = (snapshot.previousData ?? snapshot.execution).initial;
      <p id="text" [attr.data-request]="initial?.requestId" [attr.aria-busy]="!!snapshot.previousData">{{initial?.page.items?.[0]?.text}}</p>
      <button id="refresh" (click)="refresh()">Refresh</button>
      <button id="toggle" (click)="showSubscriber.set(false)">Remove subscriber</button>
      @if (showSubscriber()) { <pqe-test-subscription /> }
    </main>
  `,
})(Panel);
