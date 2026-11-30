# AWS Free account plan credits

Select **AWS** on the Connections page to monitor the remaining USD credits of an active AWS Free account plan. Provide an access key ID and its secret access key. Temporary STS credentials also require their session token and expire according to the issuer's lifetime. Credentials are entered in the admin UI. The collector does not use the host's AWS profile or instance credentials.

Grant a dedicated IAM identity this policy. The action is read-only and AWS does not define a resource-level ARN for it. [AWS Free Tier service authorization](https://docs.aws.amazon.com/service-authorization/latest/reference/list_freetier.html)

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Action": "freetier:GetAccountPlanState",
    "Resource": "*"
  }]
}
```

Each snapshot sends one signed POST with body `{}` and target `AWSFreeTierService.GetAccountPlanState` to the AWS Free Tier endpoint in `us-east-1`. The target accepts no input parameters or pagination. AWS documents free-plan monitoring through its CLI and SDK at no cost. A paid plan, expired plan, missing credits, unsupported currency or inconsistent expiry yields an unavailable observation. Bill source accounts under AWS billing transfer may lack access to these credits. AWS publishes no update interval for this balance in the referenced API. [Account plan API](https://docs.aws.amazon.com/aws-cost-management/latest/APIReference/API_freetier_GetAccountPlanState.html) · [Free Tier monitoring](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/tracking-free-tier-usage.html) · [Service endpoint](https://docs.aws.amazon.com/aws-cost-management/latest/APIReference/Welcome.html)

`aws.free_plan_credits` stores the returned `accountPlanRemainingCredits.amount` in USD as an account-level point-in-time balance. A real zero is retained. No forecast, monthly reset, account ID input, invoice estimate or Cost Explorer call is needed. Fixture tests cover fixed-origin SigV4, temporary credentials, small and zero USD balances, expired plans, and invalid data. The signer uses WebCrypto with the AWS SDK's published POST signature test vector. An unauthenticated request on 2026-11-30 verified the endpoint and its AWS JSON 1.0 missing-authentication response. A local workerd fixture exercised temporary credentials and preserved an exact decimal balance. Authenticated account verification is pending. [Monetary amount](https://docs.aws.amazon.com/aws-cost-management/latest/APIReference/API_freetier_MonetaryAmount.html) · [AWS protocol model](https://github.com/boto/botocore/blob/develop/botocore/data/freetier/2023-09-07/service-2.json) · [AWS SigV4 test suite](https://github.com/boto/botocore/tree/develop/tests/unit/auth/aws4_testsuite/post-vanilla)
