#!/usr/bin/env node
import "source-map-support/register";
import * as cdk from "aws-cdk-lib";
import { BackendStack } from "../lib/backend-stack";

const app = new cdk.App();

// One stage per run, so a plain `cdk deploy` can only ever touch production.
const dev = process.env.BACKEND_STAGE === 'dev';

new BackendStack(app, dev ? "BackendDevStack" : "BackendStack", {
  stage: dev ? "dev" : "prod",
  // SES sandbox status is per region: dev stays in one that is still sandboxed.
  env: { account: "765868434033", region: dev ? "us-west-2" : "us-east-1" },
});
