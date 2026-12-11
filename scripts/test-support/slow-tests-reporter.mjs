// Read the results of the existing run; never schedule or repeat tests.
export default class SlowTestsReporter {
  tests = [];

  onTestCaseResult(test) {
    const ms = test.diagnostic()?.duration;
    if (typeof ms === "number")
      this.tests.push({
        name: `${test.module.moduleId} > ${test.fullName}`,
        ms,
      });
  }

  onTestRunEnd() {
    console.log(
      "\nSlowest 20 tests (ms; >=5000ms requires narrowing or relocation):"
    );
    for (const test of this.tests.sort((a, b) => b.ms - a.ms).slice(0, 20))
      console.log(`${test.ms.toFixed(1)}ms ${test.name}`);
  }
}
