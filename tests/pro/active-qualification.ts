import assert from "node:assert/strict";

const retainedRc7 = Object.freeze({
  qualificationSet: "candidate-20261029-rc7",
  root: ".runtime/candidate-20261029-rc7/profiles",
  ids: Object.freeze({
    pg17: "b057b18b-12c4-4628-b5a5-f52eea8019ac",
    pg18: "f7874d79-8f65-41a8-ba36-ddc0347fb9a8",
    control: "24dc324b-e641-4987-94a5-f220604f3967",
  }),
  ports: Object.freeze({ pg17: 57332, pg18: 58332, control: 59332 }),
});

const proposedRc8 = Object.freeze({
  qualificationSet: "candidate-20261031-rc8",
  root: ".runtime/candidate-20261031-rc8/profiles",
  ids: Object.freeze({
    pg17: "166e05b9-2e0f-4022-ac3f-beabe93b5b19",
    pg18: "ee28a698-e654-4d23-8905-1f8e8046926c",
    control: "9f66be2f-dc43-400b-9f05-e8fa4fea0a3a",
  }),
  ports: Object.freeze({ pg17: 59432, pg18: 60432, control: 61432 }),
});

const approvedRc9 = Object.freeze({
  qualificationSet: "candidate-20261101-rc9",
  root: ".runtime/candidate-20261101-rc9/profiles",
  ids: Object.freeze({
    pg17: "774b42c6-95cc-428a-a179-9a83f7a437d5",
    pg18: "961b2ae9-f843-46fa-bb8b-a965341797ee",
    control: "142af6a2-6108-4140-b9ae-cc601a10bc5c",
  }),
  ports: Object.freeze({ pg17: 59532, pg18: 60532, control: 61532 }),
});

const approvedRc10 = Object.freeze({
  qualificationSet: "candidate-20261104-rc10",
  root: ".runtime/candidate-20261104-rc10/profiles",
  ids: Object.freeze({
    pg17: "727b7c10-9c06-44fe-9dab-e4f1ff675571",
    pg18: "a552d7b2-6110-4171-8594-354165e012f5",
    control: "2a966180-ae38-430f-9fe5-30bb89bafabc",
  }),
  ports: Object.freeze({ pg17: 59632, pg18: 60632, control: 61632 }),
});

const approvedRc11 = Object.freeze({
  qualificationSet: "candidate-20261104-rc11",
  root: ".runtime/candidate-20261104-rc11/profiles",
  ids: Object.freeze({
    pg17: "726983b8-774f-4451-a013-a16f6feff014",
    pg18: "6d0e5e4c-e2e3-4c62-98aa-d7b63aa1834e",
    control: "113b240a-970f-4fdb-b25f-7930f09d2111",
  }),
  ports: Object.freeze({ pg17: 59732, pg18: 60732, control: 61732 }),
});

const approvedM5Rc12 = Object.freeze({
  qualificationSet: "candidate-20261112-m5-rc12",
  root: ".runtime/candidate-20261112-m5-rc12/profiles",
  ids: Object.freeze({
    pg17: "63c1277c-1f94-4ef6-a733-6563105a1111",
    pg18: "4618d598-1f66-43b4-bca6-cc7c7717ef65",
    control: "deff2b5e-9bb0-4e8b-8aae-d906b530b9c2",
  }),
  ports: Object.freeze({ pg17: 59832, pg18: 60832, control: 61832 }),
});

function selectActiveQualification() {
  const selected = process.env.PQE_PRO_QUALIFICATION_SET;

  if (selected === approvedM5Rc12.qualificationSet) {
    return approvedM5Rc12;
  }

  if (selected === approvedRc11.qualificationSet) {
    return approvedRc11;
  }

  if (selected === approvedRc10.qualificationSet) {
    return approvedRc10;
  }

  if (selected === approvedRc9.qualificationSet) {
    return approvedRc9;
  }
  if (selected === proposedRc8.qualificationSet) {
    return proposedRc8;
  }

  // The retained default supports pure historical imports; I/O requires an explicit match.
  return retainedRc7;
}

export const activeQualification = selectActiveQualification();

export type ActiveQualificationSet = typeof activeQualification.qualificationSet;

export function assertActiveQualification(): void {
  assert.equal(
    process.env.PQE_PRO_QUALIFICATION_SET,
    activeQualification.qualificationSet,
    "EXPLICIT_OWNED_QUALIFICATION_REQUIRED",
  );
}
