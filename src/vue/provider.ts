import {
  defineComponent,
  inject,
  provide,
  toRef,
  type InjectionKey,
  type PropType,
  type Ref,
} from "vue";
import type { PqeClient } from "../browser/client.ts";

const clientKey: InjectionKey<Readonly<Ref<PqeClient>>> = Symbol("PqeClient");

export const PqeProvider = defineComponent({
  name: "PqeProvider",
  inheritAttrs: false,
  props: {
    client: { type: Object as PropType<PqeClient>, required: true },
  },
  setup(props, { slots }) {
    provide(
      clientKey,
      toRef(() => props.client),
    );
    return () => slots.default?.();
  },
});

export function usePqeClient(): PqeClient {
  const client = inject(clientKey, null)?.value;
  if (!client) {
    throw new Error("MISSING_PQE_PROVIDER");
  }
  return client;
}
