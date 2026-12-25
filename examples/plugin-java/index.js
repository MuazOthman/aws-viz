// A worked example of an aws-viz plugin that adds a programming language: Java, built with Maven.
//
// Each function is a Maven project of its own in src/handlers/<Name>:
//
//   pom.xml                          yours, created once
//   src/main/java/app/Handler.java   yours, created once
//   src/main/java/app/Generated.java rewritten on every run: clients and environment names
//
// A language says which runtimes it runs on, where the code of a function is, and which files a function
// gets. It never needs to know which framework deploys it: every target reads `artifact`.
// C#, Go or any other language is the same object with different templates.

/** @returns {import('@muazothman/aws-viz').SdkLanguageSpec} */
function client(name, type, artifact, call) {
  return {
    client: name,
    imports: [`software.amazon.awssdk.services.${artifact}.${type}`],
    declaration: `public static final ${type} ${name} = ${type}.create();`,
    packages: [`software.amazon.awssdk:${artifact}`],
    hint: (label, env) => `'${label}': Generated.${call(`Generated.${env}()`)}`,
  };
}

/** AWS SDK for Java clients for the services built into aws-viz, by kind. Services from other plugins bring their own in `sdk.languages.java`. */
const CLIENTS = {
  'aws.dynamodb.table': client('dynamoDb', 'DynamoDbClient', 'dynamodb', (env) => `dynamoDb.getItem(b -> b.tableName(${env}).key(key))`),
  'aws.s3.bucket': client('s3', 'S3Client', 's3', (env) => `s3.getObject(b -> b.bucket(${env}).key("..."))`),
  'aws.sqs.queue': client('sqs', 'SqsClient', 'sqs', (env) => `sqs.sendMessage(b -> b.queueUrl(${env}).messageBody("..."))`),
  'aws.sns.topic': client('sns', 'SnsClient', 'sns', (env) => `sns.publish(b -> b.topicArn(${env}).message("..."))`),
  'aws.events.bus': client('eventBridge', 'EventBridgeClient', 'eventbridge', (env) => `eventBridge.putEvents(b -> b.entries(e -> e.eventBusName(${env}).source("...").detailType("...").detail("{}")))`),
  'aws.lambda.function': client('lambda', 'LambdaClient', 'lambda', (env) => `lambda.invoke(b -> b.functionName(${env}).payload(payload))`),
};

/** Lambda event classes, by the TypeScript type every trigger names. Anything else is read as a map. */
const EVENTS = 'com.amazonaws.services.lambda.runtime.events.';
const TYPES = {
  APIGatewayProxyEventV2: ['APIGatewayV2HTTPEvent', 'APIGatewayV2HTTPResponse', 'APIGatewayV2HTTPResponse.builder().withStatusCode(501).withBody("{\\"message\\":\\"Not implemented\\"}").build()'],
  APIGatewayProxyWebsocketEventV2: ['APIGatewayV2WebSocketEvent'],
  SQSEvent: ['SQSEvent', 'SQSBatchResponse', 'new SQSBatchResponse(java.util.List.of())'],
  SNSEvent: ['SNSEvent'],
  S3Event: ['S3Event'],
  DynamoDBStreamEvent: ['DynamodbEvent', 'StreamsEventResponse', 'new StreamsEventResponse(java.util.List.of())'],
  ScheduledEvent: ['ScheduledEvent'],
};

const HEADER = '// Rewritten by aws-viz on every run. Do not edit: your code belongs in Handler.java.\n';

/** The event and result classes of a function. One with several kinds of trigger reads a map. */
function signature(triggers) {
  const map = { event: 'java.util.Map<String, Object>', result: 'Void', ret: 'null' };
  const types = [...new Set(triggers.map((t) => t.type))];
  if (types.length !== 1) return map;
  const t = triggers[0];
  if (t.languages?.java) return { event: t.languages.java.type, result: t.languages.java.result ?? 'Void', ret: t.languages.java.ret ?? 'null' };
  const known = TYPES[t.type];
  if (!known) return map;
  const returns = triggers.some((x) => x.result) && known[1];
  // The WebSocket response class has no builder.
  if (t.type === 'APIGatewayProxyWebsocketEventV2') return { event: EVENTS + known[0], result: 'java.util.Map<String, Object>', ret: 'java.util.Map.of("statusCode", 200, "body", "OK")' };
  const full = (code) => code.replace(/^(new )?(?=[A-Z])/, (m) => m + EVENTS);
  return { event: EVENTS + known[0], result: returns ? EVENTS + known[1] : 'Void', ret: returns ? full(known[2]) : 'null' };
}

const version = (runtime) => /\d+/.exec(runtime)?.[0] ?? '21';

function pom(name, java, packages) {
  const dependency = ([group, artifact, v]) => `    <dependency>\n      <groupId>${group}</groupId>\n      <artifactId>${artifact}</artifactId>\n${v ? `      <version>${v}</version>\n` : ''}    </dependency>\n`;
  const dependencies = [
    ['com.amazonaws', 'aws-lambda-java-core', '1.2.3'],
    ['com.amazonaws', 'aws-lambda-java-events', '3.14.0'],
    ...packages.map((p) => p.split(':')),
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!-- Created once by aws-viz; this file is yours. -->
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>app</groupId>
  <artifactId>${name}</artifactId>
  <version>1.0</version>
  <properties>
    <maven.compiler.release>${java}</maven.compiler.release>
    <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
  </properties>
  <dependencyManagement>
    <dependencies>
      <!-- Versions of every AWS SDK client. Add a client below without a version. -->
      <dependency>
        <groupId>software.amazon.awssdk</groupId>
        <artifactId>bom</artifactId>
        <version>2.29.0</version>
        <type>pom</type>
        <scope>import</scope>
      </dependency>
    </dependencies>
  </dependencyManagement>
  <dependencies>
${dependencies.map(dependency).join('')}  </dependencies>
  <build>
    <finalName>function</finalName>
    <plugins>
      <!-- One jar with everything in it, for targets that upload an archive. -->
      <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-shade-plugin</artifactId>
        <version>3.6.0</version>
        <executions>
          <execution>
            <phase>package</phase>
            <goals><goal>shade</goal></goals>
            <configuration><createDependencyReducedPom>false</createDependencyReducedPom></configuration>
          </execution>
        </executions>
      </plugin>
    </plugins>
  </build>
</project>
`;
}

/** @type {import('@muazothman/aws-viz').LanguageDefinition} */
const java = {
  name: 'java',
  title: 'Java',
  matches: (runtime) => runtime.startsWith('java'),
  defaultRuntime: 'java21',
  cdkRuntimeFamily: 'JAVA',
  gitignore: ['target/'],
  artifact(fn, config) {
    const dir = `${config.handlers.directory}/${fn.logicalId}`;
    const handler = 'app.Handler::handleRequest';
    return {
      // `sam build` finds pom.xml and runs Maven itself.
      sam: { codeUri: `${dir}/`, handler },
      // CDK and others upload the jar, so run `mvn package` in the folder first.
      code: { folder: `${dir}/target/function.jar`, handler },
    };
  },
  emit({ fn, dir, triggers, targets, sockets, sampleEvent }, out) {
    const uses = targets.map((t) => ({ ...t, java: t.sdk?.languages?.java ?? CLIENTS[t.r.kind] }));
    const clients = [...new Map(uses.filter((u) => u.java).map((u) => [u.java.client, u.java])).values()];
    const source = `${dir}/src/main/java/app`;

    let g = `${HEADER}package app;\n\n`;
    g += [...new Set(clients.flatMap((c) => c.imports))].sort().map((i) => `import ${i};\n`).join('');
    g += `\n/** Clients, names and addresses for this function, as the diagram gives them. */\nfinal class Generated {\n  private Generated() {}\n`;
    for (const c of clients) g += `\n  ${c.declaration}\n`;
    for (const t of [...uses, ...sockets]) g += `\n  static String ${t.prop}() {\n    return requireEnv("${t.envName}");\n  }\n`;
    g += `\n  static String requireEnv(String name) {\n    String value = System.getenv(name);\n    if (value == null || value.isEmpty()) throw new IllegalStateException("Environment variable " + name + " is not set.");\n    return value;\n  }\n}\n`;
    out.generated[`${source}/Generated.java`] = g;

    const s = signature(triggers);
    let h = `package app;\n\nimport com.amazonaws.services.lambda.runtime.Context;\nimport com.amazonaws.services.lambda.runtime.RequestHandler;\n\n`;
    h += `// This file is yours: aws-viz created it once and will not change it.\n// Clients and environment names for this function are in Generated.java, which aws-viz keeps up to date.\n`;
    h += `public class Handler implements RequestHandler<${s.event}, ${s.result}> {\n  @Override\n  public ${s.result} handleRequest(${s.event} event, Context context) {\n`;
    for (const u of uses) h += `    // ${u.java ? u.java.hint(u.r.label.replace(/\s+/g, ' '), u.prop, u.c) : `'${u.r.label.replace(/\s+/g, ' ')}': its name is Generated.${u.prop}()`}\n`;
    h += `    context.getLogger().log(String.valueOf(event));\n    return ${s.ret};\n  }\n}\n`;
    out.scaffolds[`${source}/Handler.java`] = h;
    const runtime = typeof fn.settings.runtime === 'string' ? fn.settings.runtime : java.defaultRuntime;
    out.scaffolds[`${dir}/pom.xml`] = pom(fn.logicalId, version(runtime), [...new Set(clients.flatMap((c) => c.packages))].sort());
    out.scaffolds[`events/${fn.logicalId}.json`] = JSON.stringify(sampleEvent, null, 2) + '\n';
    out.optional.push(`events/${fn.logicalId}.json`);
  },
  package: {
    detect: 'pom.xml',
    doc: 'built with Maven; needs mvn and unzip.',
    script: 'mvn -q -f "${dir}pom.xml" package\nmkdir -p "dist/$name"\nunzip -q -o "${dir}target/function.jar" -d "dist/$name"',
  },
};

/** @type {import('@muazothman/aws-viz').Plugin} */
module.exports = { name: 'aws-viz-plugin-java', languages: [java] };
