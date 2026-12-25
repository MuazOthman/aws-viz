"""Runs the AWS SAM transform on a template and prints the resulting CloudFormation template as JSON.

Usage: python3 scripts/sam_transform.py template.yaml
Needs the aws-sam-translator package (installed with cfn-lint).
"""
import json
import os
import sys

# The transform only needs a region name to build ARNs; nothing is sent to AWS.
os.environ.setdefault("AWS_DEFAULT_REGION", "us-east-1")

from samtranslator.translator.transform import transform
from samtranslator.yaml_helper import yaml_parse


class NoManagedPolicies:
    """The transform asks IAM for managed policy ARNs; offline, names are left as they are."""

    def load(self):
        return {}


LOCAL_PATHS = ("CodeUri", "DefinitionUri", "ContentUri", "SchemaUri", "CodeSigningConfigArn")


def package(node):
    """Stands in for `sam package`: local paths become S3 locations, which is what the transform accepts."""
    if isinstance(node, dict):
        for key, value in node.items():
            if key in LOCAL_PATHS[:4] and isinstance(value, str) and not value.startswith("s3://"):
                node[key] = "s3://bucket/key"
            else:
                package(value)
    elif isinstance(node, list):
        for item in node:
            package(item)


def main() -> int:
    with open(sys.argv[1], encoding="utf-8") as f:
        template = yaml_parse(f.read())
    package(template.get("Resources", {}))
    try:
        result = transform(template, {}, NoManagedPolicies())
    except Exception as error:  # noqa: BLE001 - report any transform failure
        causes = getattr(error, "causes", None)
        message = "; ".join(str(getattr(c, "message", c)) for c in causes) if causes else str(error)
        print(json.dumps({"error": message}))
        return 1
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
